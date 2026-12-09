/**
 * 请求被模型路由拒收后的自动恢复。
 *
 * 网关对「不读这个请求体」的错误一律回 400 + invalid_request_error，不告诉具体
 * 是上下文超长还是别的内容不合法。这种请求每轮重发都是同样的失败，会话就卡死了。
 * 这里接 `agent/request-error`：请求里没有还没卸载的图片时，走公开的
 * `ctx.compaction.compactIfNeeded` 强制压一次历史再重试，每轮只给一次机会。
 * 标准溢出码和图片被拒的路径分别归 compaction-basic 与 compaction-image-offload，
 * 不抢它们的活。
 */

/** core 已按这个码处理过溢出，不重复压。 */
const OVERFLOW_CODE = 'CONTEXT_WINDOW_EXCEEDED'

/** 路由拒绝请求体时给出的失败码与状态码。 */
const REJECTED_CODES = new Set(['INVALID_REQUEST'])
const REJECTED_STATUSES = new Set([400, 413, 415, 422])

/** 同一轮里最多压一次、重试一次；再失败就按原错误收场。 */
const MAX_RETRIES = 1

/**
 * 判断一次失败是不是「路由拒收请求体」。
 * @param {{code?: string, status?: number} | undefined} failure - provider 无关的失败事实。
 * @returns {boolean} 是否值得压缩后重试。
 */
function rejectsBody(failure) {
  if (failure === undefined || failure === null) return false
  if (failure.code === OVERFLOW_CODE) return false
  if (REJECTED_CODES.has(failure.code)) return true
  return typeof failure.status === 'number' && REJECTED_STATUSES.has(failure.status)
}

/**
 * 下一次请求里是否还带着没卸载的输入图片。有图时先让 image-offload 卸载，
 * 压缩解决不了图片被拒。
 * @param {object | undefined} session - 待检查的会话。
 * @returns {boolean} 是否还有图片会被发出去。
 */
function retainsInputImage(session) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || typeof session.eventAt !== 'function') return false
  for (const seq of nodes) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    if (event === undefined || event === null) continue
    if (event.type !== 'user/message' && event.type !== 'tool/result') continue
    let message
    try {
      message = session.deriveEventMessage(event)
    } catch {
      continue
    }
    if (message === undefined || message === null || !Array.isArray(message.content)) continue
    if (message.content.some(block => block?.type === 'image' && block.offloaded !== true)) return true
  }
  return false
}

/**
 * 挂上恢复监听。只用公开事件和 `ctx.compaction`，不改 dsh 源码。
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context。
 * @returns {() => void} 卸载函数。
 */
export function installRequestRecovery(ctx) {
  if (typeof ctx?.on !== 'function') return () => {}
  const retries = new WeakMap()
  const off = ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
    const advance = typeof next === 'function' ? next : () => undefined
    if (signal?.aborted === true) return advance()
    if (!rejectsBody(failure)) return advance()
    if (retainsInputImage(agent?.session)) return advance()
    const compaction = typeof ctx.get === 'function' ? ctx.get('compaction') : undefined
    if (compaction === undefined || compaction === null || typeof compaction.compactIfNeeded !== 'function') return advance()
    const used = retries.get(agent) ?? 0
    if (used >= MAX_RETRIES) return advance()
    retries.set(agent, used + 1)
    let result
    try {
      result = await compaction.compactIfNeeded(agent, 'context-overflow', signal)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.('[dsh-session-kit] 请求恢复的压缩失败：' + message)
      return advance()
    }
    // 没有可压的跨度，重发也还是同一条请求，交回上游报错。
    if (result === null || result === undefined) return advance()
    ctx.logger?.warn?.('[dsh-session-kit] 请求被拒且不是标准溢出码，已压缩历史并重试一次')
    return { kind: 'retry' }
  })
  const release = ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') retries.delete(agent)
  })
  return () => {
    try {
      if (typeof off === 'function') off()
      if (typeof release === 'function') release()
    } catch {
      // 卸载失败不影响退出
    }
  }
}