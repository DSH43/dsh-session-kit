/**
 * dsh-session-release —— host 半。给 dsh Web 补一个「按 id 释放活会话」的能力。
 *
 * dsh 自己没留这个入口：session-controller 调 ctx.agents.create()/resume() 时只取
 * 了 .agent，AgentHandle 连同它的 dispose() 一起丢了（Web 端没有 ACP 那样的持有者），
 * 于是打开过的会话一直挂在 Host 进程里，直到进程退出。插件从 SessionStore 或
 * AgentRegistry 都拿不回那个 handle。
 *
 * 这里做运行时接管：在 Host 进程里包一层 ctx.agents.create/resume，把返回的
 * AgentHandle 按 session id 记下来。要释放时调 handle.dispose()，它会按 agent-loop
 * 的拆除顺序走完：cancel 当前轮 → 等 idle → 卸 scope → 关写句柄（落盘）→ 从
 * AgentRegistry 和 SessionStore 摘除 → 发 agent/disposed 与 session/disposed。
 *
 * 对外的服务名是 sessionRelease：
 *   ready(sessionId): boolean   —— 现在能不能释放（live、有 handle、handle 对应当前 agent）
 *   release(sessionId): Promise —— 执行释放，返回 { released, reason? }
 *
 * 给 dsh-session-delete 这类插件消费：没装本插件时 delete 继续按老路 409；装了本插件，
 * delete 先 release 再删盘，不需要重启 dsh。
 *
 * 已知边界：
 *  - 只覆盖本插件加载之后经 ctx.agents.create/resume 发布的 Agent。插件热重载会清表，
 *    此前发布的会话退回「重启后再删」。
 *  - register() 直接注册的 Agent（配置里的启动 Agent）没有 handle，不在覆盖范围。
 *  - dispose() 会取消正在跑的轮次并丢弃排队中的 inbox，这正是删除想要的语义。
 */

export const name = 'dsh-session-release'

/** agents 提供 create/resume，sessions 用来判定会话是否还挂在进程里。 */
export const inject = ['agents', 'sessions']

/** handle.dispose() 的最长等待时间；超时通常意味着某个工具没有响应 abort。 */
const DISPOSE_TIMEOUT_MS = 30_000

/** @type {Map<string, { agent: any, dispose: () => Promise<void> }>} */
const handles = new Map()

/**
 * 挂载：接管 handle、登记服务。
 * @param {object} ctx - host context.
 */
export function apply(ctx) {
  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  if (agents === undefined || sessions === undefined) return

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
    handles.clear()
  }, 'dsh-session-release: handle capture')

  ctx.provide('sessionRelease', { ready, release })

  /**
   * 现在能不能释放这条会话。
   * @param {string} sessionId - 会话 id.
   * @returns {boolean} live 且有对得上当前 Agent 的 handle 时才为 true.
   */
  function ready(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (sessions.get(sessionId) === undefined) return false
    const handle = handles.get(sessionId)
    if (handle === undefined) return false
    const agent = agents.get(sessionId)
    return agent !== undefined && agent === handle.agent
  }

  /**
   * 释放一条活会话：取消当前轮、等 idle、关写句柄、摘出两个注册表。
   * @param {string} sessionId - 会话 id.
   * @returns {Promise<{ released: boolean, reason?: string, message?: string }>} 结果；失败时 reason 说明原因.
   */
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
}
