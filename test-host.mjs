/**
 * dsh-session-kit host 半的单元测试：假 ctx + 假 HTTP，验证
 *  - sessionRelease：handle 登记、释放、stale / no-handle / 卸载恢复；
 *  - sessionPurge：冷删、活会话 409、释放后删盘、非法 id；
 *  - 删除路由：200 / 409 / 403 / 415 四条分支。
 */

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const { apply } = await import('./host.js')

const SESSION_ID = 'session-1111'

/** 假 Cordis ctx：provide 出来的服务要能被同一插件的 get 读到。 */
function fakeCtx(values) {
  const services = new Map()
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    get: (name) => (services.has(name) ? services.get(name) : values[name]),
    provide: (name, value) => {
      services.set(name, value)
      const cleanup = () => { services.delete(name) }
      cleanups.push(cleanup)
      return cleanup
    },
    effect: (setup) => {
      const cleanup = setup()
      cleanups.push(cleanup)
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
    on: (event, callback) => {
      listeners.set(event, callback)
      return () => { listeners.delete(event) }
    },
    inject: (deps, callback) => {
      if (deps.every((dep) => ctx.get(dep) !== undefined)) callback(ctx)
      return () => {}
    },
    logger: { error() {}, warn() {} },
  }
  return {
    ctx,
    services,
    emit: (event, payload) => { listeners.get(event)?.(payload) },
    listener: (event) => listeners.get(event),
    dispose: () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup?.() },
  }
}

/** 仅释放能力：agents/sessions 两个服务，没有 webServer。 */
function releaseBench() {
  const live = new Map()
  const sessions = new Map()
  const disposed = []
  const sessionsService = { get: (id) => sessions.get(id) }
  const makeHandle = (id) => {
    const agent = { id }
    live.set(id, agent)
    sessions.set(id, { header: { id } })
    return {
      agent,
      dispose: async () => {
        disposed.push(id)
        live.delete(id)
        sessions.delete(id)
      },
    }
  }
  const agentsService = {
    get: (id) => live.get(id),
    async resume() { return makeHandle('s1') },
    async create() { return makeHandle('s2') },
  }
  const originalResume = agentsService.resume
  const originalCreate = agentsService.create
  const f = fakeCtx({ agents: agentsService, sessions: sessionsService })
  apply(f.ctx)
  return { ...f, live, sessions, disposed, agentsService, originalResume, originalCreate }
}

async function benchDelete() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-kit-'))
  const sessionDir = join(home, 'sessions', '--proj--', SESSION_ID)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, 'session.lock'), '')
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, `${SESSION_ID}.json`), '{}')

  const liveSessions = new Map()
  const liveAgents = new Map()
  const disposed = []
  const calls = { detached: [], archived: [], unarchived: [], unpinned: [] }
  const workspace = {
    sessionIds: [SESSION_ID],
    async detachSession(id) { calls.detached.push(id) },
  }
  const registry = {
    list: () => [workspace],
    async unarchiveSession(id) { calls.unarchived.push(id) },
    async unpinSession(id) { calls.unpinned.push(id) },
    async archiveSession(id) { calls.archived.push(id) },
  }
  const sessions = { get: (id) => liveSessions.get(id) }
  function handle(id) {
    const agent = { id }
    liveAgents.set(id, agent)
    liveSessions.set(id, { header: { id } })
    return {
      agent,
      dispose: async () => {
        disposed.push(id)
        liveAgents.delete(id)
        liveSessions.delete(id)
      },
    }
  }
  const agents = {
    get: (id) => liveAgents.get(id),
    async resume() { return handle(SESSION_ID) },
    async create() { return handle('session-2222') },
  }
  const routes = []
  const values = {
    agents,
    sessions,
    workspaceRegistry: registry,
    dshHomePath: () => home,
    webServer: { register: (route) => { routes.push(route); return () => {} } },
  }
  const f = fakeCtx(values)
  apply(f.ctx)
  assert.equal(routes.length, 1, 'webServer 存在时应注册删除路由')

  function request(body, headers = {}) {
    const text = JSON.stringify(body)
    return {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() { yield Buffer.from(text) },
    }
  }
  function response() {
    return {
      status: 0,
      payload: undefined,
      writeHead(status) { this.status = status },
      end(text) { this.payload = JSON.parse(text) },
    }
  }
  async function call(body = { sessionId: SESSION_ID }, headers) {
    const res = response()
    routes[0].handler(request(body, headers), res)
    // 路由是 fire-and-forget：等 handleDelete 把响应写完。
    for (let tick = 0; tick < 200 && res.payload === undefined; tick++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.notEqual(res.payload, undefined, 'handler 应在超时前写完响应')
    return res
  }

  return {
    home, sessionDir, cacheDir, calls, liveSessions, liveAgents, disposed,
    services: f.services, routes, call, agentsService: agents,
    cleanup: () => rm(home, { recursive: true, force: true }),
  }
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

// ---------- sessionRelease ----------

// 1. resume 返回的 handle 被登记，ready 为真，release 走 dispose 并摘掉会话。
{
  const b = releaseBench()
  const handle = await b.agentsService.resume({})
  assert.equal(handle.agent.id, 's1')
  const service = b.services.get('sessionRelease')
  assert.ok(service, 'sessionRelease 服务应已登记')
  assert.equal(service.ready('s1'), true)
  assert.deepEqual(await service.release('s1'), { released: true })
  assert.deepEqual(b.disposed, ['s1'])
  assert.equal(b.sessions.get('s1'), undefined)
  assert.equal(service.ready('s1'), false)
  b.dispose()
}

// 2. create 返回的 handle 同样被登记。
{
  const b = releaseBench()
  await b.agentsService.create({})
  assert.equal(b.services.get('sessionRelease').ready('s2'), true)
  assert.deepEqual(await b.services.get('sessionRelease').release('s2'), { released: true })
  b.dispose()
}

// 3. 没登记 handle 的活会话：ready 为假，release 报 no-handle。
{
  const b = releaseBench()
  b.live.set('s1', { id: 's1' })
  b.sessions.set('s1', { header: { id: 's1' } })
  const service = b.services.get('sessionRelease')
  assert.equal(service.ready('s1'), false)
  assert.deepEqual(await service.release('s1'), { released: false, reason: 'no-handle' })
  b.dispose()
}

// 4. handle 与当前 agent 不一致：ready 为假，release 报 stale-handle。
{
  const b = releaseBench()
  await b.agentsService.resume({})
  b.live.set('s1', { id: 's1' })
  const service = b.services.get('sessionRelease')
  assert.equal(service.ready('s1'), false)
  assert.deepEqual(await service.release('s1'), { released: false, reason: 'stale-handle' })
  b.dispose()
}

// 5. 会话已冷：ready 为假，release 报 not-live。
{
  const b = releaseBench()
  const service = b.services.get('sessionRelease')
  assert.equal(service.ready('missing'), false)
  assert.deepEqual(await service.release('missing'), { released: false, reason: 'not-live' })
  b.dispose()
}

// 6. dispose 抛错时如实返回 dispose-failed。
{
  const live = new Map()
  const sessions = new Map()
  const agentsService = {
    get: (id) => live.get(id),
    async resume() {
      const agent = { id: 's1' }
      live.set('s1', agent)
      sessions.set('s1', { header: { id: 's1' } })
      return { agent, dispose: async () => { throw new Error('close failed') } }
    },
  }
  const f = fakeCtx({ agents: agentsService, sessions: { get: (id) => sessions.get(id) } })
  apply(f.ctx)
  await agentsService.resume({})
  assert.deepEqual(await f.services.get('sessionRelease').release('s1'), {
    released: false, reason: 'dispose-failed', message: 'close failed',
  })
  f.dispose()
}

// 7. 插件卸载后恢复原方法。
{
  const b = releaseBench()
  b.dispose()
  assert.equal(b.agentsService.resume, b.originalResume)
  assert.equal(b.agentsService.create, b.originalCreate)
}

// 7b. 插件热重载（卸载后重新 apply）不清 handle：活会话仍然能释放、能删。
{
  const b = releaseBench()
  await b.agentsService.resume({})
  b.dispose()
  apply(b.ctx)
  const service = b.services.get('sessionRelease')
  assert.ok(service, '重新 apply 后 sessionRelease 应重新登记')
  assert.equal(service.ready('s1'), true, '热重载后活会话的 handle 必须还在')
  assert.deepEqual(await service.release('s1'), { released: true })
  assert.deepEqual(b.disposed, ['s1'])
  assert.equal(b.sessions.get('s1'), undefined)
  b.dispose()
}

// 7c. 热重载期间已经退出的会话：重新 apply 时剪掉，不留死登记。
{
  const b = releaseBench()
  await b.agentsService.resume({})
  b.live.delete('s1')
  b.sessions.delete('s1')
  b.dispose()
  apply(b.ctx)
  assert.equal(b.services.get('sessionRelease').ready('s1'), false)
  b.dispose()
}

// 8. agent/disposed 会把登记表清掉，之后的 ready 为假。
{
  const b = releaseBench()
  await b.agentsService.resume({})
  b.emit('agent/disposed', { agent: b.live.get('s1') })
  assert.equal(b.services.get('sessionRelease').ready('s1'), false)
  b.dispose()
}

// ---------- sessionPurge + 路由 ----------

// 9. 冷会话：服务直接删盘 + 摘账。
{
  const b = await benchDelete()
  b.liveSessions.delete(SESSION_ID)
  const purge = b.services.get('sessionPurge')
  assert.equal(purge.canPurge(SESSION_ID), true)
  const result = await purge.purge(SESSION_ID)
  assert.deepEqual(result, { removed: true, detached: 1, released: false })
  assert.equal(await exists(b.sessionDir), false)
  assert.equal(await exists(join(b.cacheDir, `${SESSION_ID}.json`)), false)
  assert.deepEqual(b.calls.detached, [SESSION_ID])
  assert.deepEqual(b.calls.archived, [])
  await b.cleanup()
}

// 10. 非法 id：canPurge 为假，purge 抛 session/invalid-id，磁盘不动。
{
  const b = await benchDelete()
  const purge = b.services.get('sessionPurge')
  assert.equal(purge.canPurge('../etc/passwd'), false)
  await assert.rejects(
    purge.purge('../etc/passwd'),
    (error) => error.code === 'session/invalid-id',
  )
  assert.equal(await exists(b.sessionDir), true)
  await b.cleanup()
}

// 11. 活会话、没接管到 handle：canPurge 为假，purge 抛 session/live，磁盘不动。
{
  const b = await benchDelete()
  b.liveSessions.set(SESSION_ID, { header: { id: SESSION_ID } })
  const purge = b.services.get('sessionPurge')
  assert.equal(purge.canPurge(SESSION_ID), false)
  await assert.rejects(
    purge.purge(SESSION_ID),
    (error) => error.code === 'session/live',
  )
  assert.deepEqual(b.calls.archived, [])
  assert.equal(await exists(b.sessionDir), true)
  await b.cleanup()
}

// 12. 活会话、handle 已接管：归档 → 释放 → 删盘。
{
  const b = await benchDelete()
  await b.agentsService.resume({})
  const purge = b.services.get('sessionPurge')
  assert.equal(purge.canPurge(SESSION_ID), true)
  const result = await purge.purge(SESSION_ID)
  assert.deepEqual(result, { removed: true, detached: 1, released: true })
  assert.deepEqual(b.disposed, [SESSION_ID])
  assert.deepEqual(b.calls.archived, [SESSION_ID])
  assert.deepEqual(b.calls.unarchived, [SESSION_ID])
  assert.deepEqual(b.calls.unpinned, [SESSION_ID])
  assert.equal(await exists(b.sessionDir), false)
  await b.cleanup()
}

// 13. 路由：冷会话 200；活会话没 handle 409。
{
  const b = await benchDelete()
  b.liveSessions.delete(SESSION_ID)
  const ok = await b.call()
  assert.equal(ok.status, 200, JSON.stringify(ok.payload))
  await b.cleanup()

  const live = await benchDelete()
  live.liveSessions.set(SESSION_ID, { header: { id: SESSION_ID } })
  const refused = await live.call()
  assert.equal(refused.status, 409)
  assert.equal(refused.payload.code, 'session/live')
  await live.cleanup()
}

// 14. 路由：跨站请求 403，非 JSON 415，GET 405。
{
  const b = await benchDelete()
  const cross = await b.call(undefined, { 'sec-fetch-site': 'cross-site' })
  assert.equal(cross.status, 403)
  const form = await b.call(undefined, { 'content-type': 'application/x-www-form-urlencoded' })
  assert.equal(form.status, 415)
  const res = response405()
  b.routes[0].handler({ method: 'GET', headers: {} }, res)
  assert.equal(res.status, 405)
  await b.cleanup()

  function response405() {
    return {
      status: 0,
      payload: undefined,
      writeHead(status) { this.status = status },
      end(text) { this.payload = JSON.parse(text) },
    }
  }
}

// 15. 请求被拒：压一次重试，预算用完后交回；idle 后重新给一次。
{
  const calls = []
  const compaction = {
    async compactIfNeeded(agent, trigger) {
      calls.push(trigger)
      return { shadowedSeqs: [] }
    },
  }
  const f = fakeCtx({ agents: { get: () => undefined }, sessions: { get: () => undefined }, compaction })
  apply(f.ctx)
  const handler = f.listener('agent/request-error')
  assert.equal(typeof handler, 'function', 'request recovery listener registered')
  const signal = new AbortController().signal
  const agent = { session: { surface: { nodes: [] } } }

  const action = await handler({ agent, failure: { code: 'INVALID_REQUEST', status: 400 }, signal }, async () => 'next')
  assert.deepEqual(action, { kind: 'retry' })
  assert.deepEqual(calls, ['context-overflow'])

  const again = await handler({ agent, failure: { code: 'INVALID_REQUEST', status: 400 }, signal }, async () => 'next')
  assert.equal(again, 'next', 'the retry budget is spent')
  assert.equal(calls.length, 1)

  f.listener('agent/status')({ agent, status: 'idle' })
  const fresh = await handler({ agent, failure: { status: 400 }, signal }, async () => 'next')
  assert.deepEqual(fresh, { kind: 'retry' }, 'a new turn gets a fresh budget')
  f.dispose()
}

// 16. 带图的拒绝让给 image-offload；标准溢出码让给 compaction-basic；压不出东西就不盲重试。
{
  const calls = []
  let result = { shadowedSeqs: [] }
  const compaction = { async compactIfNeeded(agent, trigger) { calls.push(trigger); return result } }
  const f = fakeCtx({ agents: { get: () => undefined }, sessions: { get: () => undefined }, compaction })
  apply(f.ctx)
  const handler = f.listener('agent/request-error')
  const signal = new AbortController().signal

  const imageAgent = {
    session: {
      surface: { nodes: [1] },
      eventAt: () => ({ type: 'user/message' }),
      deriveEventMessage: () => ({ content: [{ type: 'image', attachment: { name: 'shot.png' } }] }),
    },
  }
  assert.equal(
    await handler({ agent: imageAgent, failure: { code: 'INVALID_REQUEST', status: 400 }, signal }, async () => 'next'),
    'next',
  )
  assert.equal(calls.length, 0)

  const plain = { session: { surface: { nodes: [] } } }
  assert.equal(
    await handler({ agent: plain, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal }, async () => 'next'),
    'next',
  )
  assert.equal(calls.length, 0)

  result = null
  assert.equal(
    await handler({ agent: plain, failure: { code: 'INVALID_REQUEST', status: 400 }, signal }, async () => 'next'),
    'next',
  )
  assert.equal(calls.length, 1, 'a compaction that finds no range does not retry blind')
  f.dispose()
}

console.log('dsh-session-kit host: all checks passed')