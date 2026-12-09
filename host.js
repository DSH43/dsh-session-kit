/**
 * dsh-session-kit —— host 半。把三件会话事并进一个进程内插件：
 *
 *  1. sessionRelease：在 Host 进程里接管 AgentHandle，按 id 释放活会话。
 *  2. sessionPurge：永久删除一条会话（日志、工作区记账、归档/置顶、投影缓存）。
 *  3. 删除路由：POST /plugins/dsh-session-kit/delete，给客户端菜单用。
 *
 * 这两件本来是 dsh-session-delete 和它的可选补丁 dsh-session-release 两个包，
 * 合成一个之后没有了「装没装补丁」的分叉：handle 接管永远在，活会话默认就能删；
 * 只有接管不到 handle 的会话（插件加载前就打开过、register() 直接注册的启动 Agent）
 * 才回到 409「重启 dsh 后再删」。
 *
 * 删除顺序是有意的：
 *   活会话先归档（stopActivity）停掉定时任务/后台任务/子 agent，再释放会话
 *   （cancel 轮次、关写句柄、摘出注册表），最后才删盘。反过来会出现
 *   「刚释放完，定时任务又把会话拉起来」的竞态。
 *
 * 所有 dsh 服务都通过 ctx.get 软取，拿不到就跳过对应部分，不抛到启动路径。
 */

import { readdir, rm, stat } from 'node:fs/promises'
import { installRequestRecovery } from './recovery.js'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-session-kit'

/** agents 提供 create/resume，sessions 用来判定会话是否还挂在进程里。 */
export const inject = ['agents', 'sessions']

const ROUTE_PATH = '/plugins/dsh-session-kit/delete'
const MAX_BODY_BYTES = 4096
/**
 * Session id 只允许安全字符，杜绝路径穿越。
 * 老会话的目录名是裸 UUID（不带 `session-` 前缀），所以不锁定前缀。
 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** handle.dispose() 的最长等待时间；超时通常意味着某个工具没有响应 abort。 */
const DISPOSE_TIMEOUT_MS = 30_000

/** 写 JSON 响应；socket 已断开时吞掉。 */
function send(res, status, body) {
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(JSON.stringify(body))
  } catch {
    // socket gone
  }
}

/**
 * 请求是不是 dsh 自己页面发出的。
 *
 * 浏览器一定带 `Sec-Fetch-Site`：同源是 `same-origin`，别的网站发来的是
 * `cross-site`（不同端口的 localhost 是 `same-site`，一样拒），页面脚本改不了这个头。
 * 缺失说明不是浏览器发的（curl 之类本机进程），本机进程本来就能直接动磁盘，放行。
 */
function fromOwnPage(req) {
  const site = req.headers['sec-fetch-site']
  return site === undefined || site === 'same-origin'
}

/** 只收 JSON 请求体：跨站表单发不出这个 Content-Type，发出来也会触发预检。 */
function isJsonRequest(req) {
  const raw = req.headers['content-type']
  if (typeof raw !== 'string') return false
  return raw.split(';', 1)[0].trim().toLowerCase() === 'application/json'
}

/** 读取有大小上限的 JSON 请求体。 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text === '' ? {} : JSON.parse(text)
}

/** 从一个工作区注册表里摘账；返回摘掉的记录数。 */
async function detachFromWorkspaces(registry, sessionId) {
  let detached = 0
  for (const workspace of registry.list()) {
    if (!workspace.sessionIds.includes(sessionId)) continue
    await workspace.detachSession(sessionId)
    detached += 1
  }
  // 归档 / 置顶集合是注册表全局的；删掉的 id 留在里面会变成幽灵条目。
  try {
    await registry.unarchiveSession(sessionId)
  } catch {
    // 没归档过，或旧版本没有这个 API：都无所谓
  }
  try {
    await registry.unpinSession(sessionId)
  } catch {
    // 没置顶过，或旧版本没有这个 API：都无所谓
  }
  return detached
}

/** 删掉所有项目目录下的这个会话目录；返回是否删到了东西。 */
async function removeSessionDirs(sessionsRoot, sessionId) {
  let projects
  try {
    projects = await readdir(sessionsRoot)
  } catch {
    return false
  }
  let removed = false
  for (const project of projects) {
    const dir = join(sessionsRoot, project, sessionId)
    try {
      if (!(await stat(dir)).isDirectory()) continue
      await rm(dir, { recursive: true, force: true })
      removed = true
    } catch {
      // ENOENT：这个项目下没这条会话；权限等其他错误留给下一轮
    }
  }
  return removed
}

/** 删掉投影缓存记录和它的 .bak 备份。 */
async function removeProjectionCache(cacheDir, sessionId) {
  let entries
  try {
    entries = await readdir(cacheDir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry !== `${sessionId}.json` && !entry.startsWith(`${sessionId}.json.bak.`)) continue
    try {
      await rm(join(cacheDir, entry), { force: true })
    } catch {
      // 缓存是派生数据，删不掉也不影响正确性
    }
  }
}

/**
 * 删除被拒绝时抛出，`code` 是稳定契约：`session/invalid-id`、`session/live`。
 * 其他失败按普通异常抛，调用方应当当成内部错误处理。
 */
export class SessionPurgeError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 给人看的说明
   */
  constructor(code, message) {
    super(message)
    this.name = 'SessionPurgeError'
    this.code = code
  }
}

/** dsh 启动器会 provide dshHomePath；老/精简组合里没有就退回 DSH_HOME 或 ~/.dsh。 */
function resolveDshHome(ctx) {
  const dshHomePath = ctx.get('dshHomePath')
  return typeof dshHomePath === 'function'
    ? dshHomePath()
    : (process.env.DSH_HOME || join(homedir(), '.dsh'))
}

/** 同一条会话的删除请求串行化：第二个调用等第一个的结果，不再走一遍释放和删盘。 */
const inFlightPurges = new Map()

/**
 * 已接管的 AgentHandle，按 session id 记。
 *
 * 表挂在进程级、以 agents 服务分桶，而不是跟着本模块走：插件热重载会换掉
 * 模块，但活会话和它们的 handle 还属于同一个 Host 进程。表跟模块走会在重载
 * 时丢掉全部登记，那些会话之后既释放不了也删不掉（一直 409 到重启）。桶键用
 * agents 实例，测试或同进程多套 Host 组合之间互不串味。
 */
const HANDLE_STASH = Symbol.for('dsh-session-kit.handles')

/** 取（或建）这个 agents 服务对应的 handle 表。 */
function handleTableFor(agents) {
  let stash = globalThis[HANDLE_STASH]
  if (stash === undefined) {
    stash = new WeakMap()
    globalThis[HANDLE_STASH] = stash
  }
  let table = stash.get(agents)
  if (table === undefined) {
    table = new Map()
    stash.set(agents, table)
  }
  return table
}

/** 清掉已经不在进程里的条目；活会话的 handle 一律保留（热重载后还要用）。 */
function pruneHandles(handles, agents) {
  for (const id of handles.keys()) {
    if (agents.get(id) === undefined) handles.delete(id)
  }
}

/**
 * 永久删除一条会话，HTTP 路由和其他 host 插件共用这一份实现。
 *
 * 步骤：活会话先释放 → 摘工作区记账和归档/置顶集合 → 删日志目录 → 删投影缓存。
 * 任何一步拒绝都会抛 {@link SessionPurgeError}，抛出时磁盘上的日志尚未删除，
 * 调用方可以安全地保留原会话。
 *
 * @param {object} ctx Cordis 上下文
 * @param {string} sessionId 会话 id
 * @returns {Promise<{removed: boolean, detached: number, released: boolean}>}
 */
export function purgeSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    return Promise.reject(new SessionPurgeError('session/invalid-id', 'invalid sessionId'))
  }
  const running = inFlightPurges.get(sessionId)
  if (running !== undefined) return running
  const task = purgeNow(ctx, sessionId).finally(() => {
    inFlightPurges.delete(sessionId)
  })
  inFlightPurges.set(sessionId, task)
  return task
}

async function purgeNow(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  // 还挂在 Host 进程里的会话，先释放；释放失败就拒绝——只动磁盘摘不掉内存里的那条。
  let released = false
  if (sessions !== undefined && sessions.get(sessionId) !== undefined) {
    const outcome = await releaseLiveSession(ctx, sessionId)
    if (outcome.ok !== true || sessions.get(sessionId) !== undefined) {
      throw new SessionPurgeError(
        'session/live',
        outcome.ok === true ? '会话刚被重新打开，稍后再删' : outcome.error,
      )
    }
    released = true
  }

  const home = resolveDshHome(ctx)

  let detached = 0
  const registry = ctx.get('workspaceRegistry')
  if (registry !== undefined) {
    try {
      detached = await detachFromWorkspaces(registry, sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-session-kit] detaching ${sessionId} failed: ${String(error)}`)
    }
  }

  const removed = await removeSessionDirs(join(home, 'sessions'), sessionId)
  await removeProjectionCache(join(home, 'storages', 'session_projcache', 'sessions'), sessionId)
  return { removed, detached, released }
}

/**
 * 把一条还挂在 Host 进程里的会话释放掉，供删盘前调用。
 *
 * 先归档：归档用 stopActivity 走 workspace/session-stop 的提供方，停掉定时任务、
 * 后台任务和子 agent，并把行从侧栏隐藏；这样释放之后不会有任务又把会话拉起来。
 * 释放失败就取消归档，行回到原位。
 */
async function releaseLiveSession(ctx, sessionId) {
  const release = ctx.get('sessionRelease')
  if (release === undefined || typeof release.release !== 'function') {
    return { ok: false, error: '会话还在 dsh 进程里，重启 dsh 后再删' }
  }
  let canRelease = false
  try {
    canRelease = typeof release.ready === 'function' && release.ready(sessionId) === true
  } catch {
    canRelease = false
  }
  if (!canRelease) {
    // handle 没登记上：插件加载前就打开过、热重载清了表，或启动 Agent。
    return { ok: false, error: '会话还在 dsh 进程里，重启 dsh 后再删' }
  }
  const registry = ctx.get('workspaceRegistry')
  let archived = false
  if (registry !== undefined) {
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
      archived = true
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-session-kit] archiving ${sessionId} before release failed: ${String(error)}`)
    }
  }
  let outcome
  try {
    outcome = await release.release(sessionId)
  } catch (error) {
    outcome = {
      released: false,
      reason: 'release-error',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  if (outcome !== undefined && outcome !== null && outcome.released === true) return { ok: true }
  if (archived) {
    try {
      await registry.unarchiveSession(sessionId)
    } catch {
      // 取消归档失败只影响侧栏显示；删除已经放弃，不再向上抛。
    }
  }
  const reason = outcome?.reason === undefined ? 'unknown' : String(outcome.reason)
  return { ok: false, error: `删除前没能从 dsh 进程里释放这条会话（${reason}），重启 dsh 后再删` }
}

/**
 * 现在能不能删这条会话：id 合法，并且它不在 Host 进程里，或者能释放它。
 * 不能删时 `purge` 会抛 `session/live`。
 *
 * @param {object} ctx Cordis 上下文
 * @param {string} sessionId 会话 id
 * @returns {boolean}
 */
export function canPurgeSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return false
  const sessions = ctx.get('sessions')
  if (sessions === undefined || sessions.get(sessionId) === undefined) return true
  const release = ctx.get('sessionRelease')
  if (release === undefined || typeof release.ready !== 'function') return false
  try {
    return release.ready(sessionId) === true
  } catch {
    return false
  }
}

/** POST /plugins/dsh-session-kit/delete —— 永久删除一条会话。 */
async function handleDelete(req, res, ctx) {
  if (req.method !== 'POST') {
    send(res, 405, { error: 'POST only' })
    return
  }
  if (!fromOwnPage(req)) {
    send(res, 403, { error: 'cross-origin request refused' })
    return
  }
  if (!isJsonRequest(req)) {
    send(res, 415, { error: 'Content-Type must be application/json' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch {
    send(res, 400, { error: 'malformed JSON body' })
    return
  }
  try {
    const result = await purgeSession(ctx, body?.sessionId)
    send(res, 200, result)
  } catch (error) {
    if (error instanceof SessionPurgeError && error.code === 'session/invalid-id') {
      send(res, 400, { error: 'invalid sessionId' })
      return
    }
    if (error instanceof SessionPurgeError && error.code === 'session/live') {
      send(res, 409, { code: 'session/live', error: error.message })
      return
    }
    send(res, 500, { error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * 在 Host 进程里接管 ctx.agents.create/resume，把 AgentHandle 按 session id 记下来。
 * 插件卸载时恢复原方法；agent/disposed 时把表里对应的旧 handle 清掉；卸载本身
 * 不清表——热重载后新模块接着用，不然活会话就再也释放不掉了。
 */
function captureHandles(ctx, agents, handles) {
  // 上一次加载可能没来得及清理（崩溃、卸载被打断）：先剪掉已经退出的会话。
  pruneHandles(handles, agents)
  /** 恢复原方法的动作，插件卸载时逐个执行。 */
  const undo = []
  for (const method of ['create', 'resume']) {
    const original = agents[method]
    if (typeof original !== 'function') continue
    const wrapped = async function (...args) {
      const handle = await original.apply(this, args)
      if (handle !== undefined && handle !== null
        && handle.agent !== undefined && typeof handle.dispose === 'function') {
        handles.set(handle.agent.id, handle)
      }
      return handle
    }
    agents[method] = wrapped
    undo.push(() => {
      if (agents[method] === wrapped) agents[method] = original
    })
  }

  // Agent 从别处被拆掉（ACP 关闭、插件卸载、旧 handle 过期）时把表清干净。
  ctx.on('agent/disposed', ({ agent }) => {
    const handle = handles.get(agent.id)
    if (handle !== undefined && handle.agent === agent) handles.delete(agent.id)
  })

  ctx.effect(() => () => {
    for (const restore of undo) {
      try {
        restore()
      } catch {
        // 恢复失败不影响卸载
      }
    }
    pruneHandles(handles, agents)
  }, 'dsh-session-kit: handle capture')
}

/** 注册删除路由和两个 host 服务。 */
export function apply(ctx) {
  // 请求被路由拒收时的压缩重试，只依赖 agent 事件和 compaction，不占 agents/sessions。
  ctx.effect(() => installRequestRecovery(ctx), 'dsh-session-kit: request recovery')

  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  if (agents === undefined || sessions === undefined) return

  const handles = handleTableFor(agents)
  captureHandles(ctx, agents, handles)

  function ready(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (sessions.get(sessionId) === undefined) return false
    const handle = handles.get(sessionId)
    if (handle === undefined) return false
    const agent = agents.get(sessionId)
    return agent !== undefined && agent === handle.agent
  }

  async function release(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return { released: false, reason: 'invalid-id' }
    if (sessions.get(sessionId) === undefined) return { released: false, reason: 'not-live' }
    const handle = handles.get(sessionId)
    if (handle === undefined) return { released: false, reason: 'no-handle' }
    const agent = agents.get(sessionId)
    if (agent !== undefined && agent !== handle.agent) {
      handles.delete(sessionId)
      return { released: false, reason: 'stale-handle' }
    }
    // 先摘表：同一 id 在下一次 resume 时会重新登记，旧 handle 不能覆盖新会话。
    handles.delete(sessionId)

    let timer
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => { resolve('timeout') }, DISPOSE_TIMEOUT_MS)
      if (typeof timer.unref === 'function') timer.unref()
    })
    try {
      const outcome = await Promise.race([
        handle.dispose().then(() => 'done'),
        timedOut,
      ])
      if (outcome === 'timeout') return { released: false, reason: 'timeout' }
    } catch (error) {
      return {
        released: false,
        reason: 'dispose-failed',
        message: error instanceof Error ? error.message : String(error),
      }
    } finally {
      clearTimeout(timer)
    }
    // dispose 的拆除序列以 detachSession 收尾；这里再确认一次，防止拆卸中途被别的路径挂回来。
    if (sessions.get(sessionId) !== undefined) return { released: false, reason: 'still-live' }
    return { released: true }
  }

  ctx.effect(() => ctx.provide('sessionRelease', { ready, release }), 'dsh-session-kit: sessionRelease')

  // 服务先挂：别的插件（比如「整理」）靠 ctx.get('sessionPurge') 判断能不能删。
  ctx.effect(() => ctx.provide('sessionPurge', {
    canPurge: (sessionId) => canPurgeSession(ctx, sessionId),
    purge: (sessionId) => purgeSession(ctx, sessionId),
  }), 'dsh-session-kit: sessionPurge')

  // webServer 不在就只提供 host 服务，不注册路由（headless 组合也能用）。
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.get('webServer')
    if (webServer === undefined) return
    scope.effect(() => webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: (req, res) => {
        void handleDelete(req, res, ctx).catch((error) => {
          send(res, 500, { error: error instanceof Error ? error.message : String(error) })
        })
      },
    }), 'dsh-session-kit: delete route')
  })
}