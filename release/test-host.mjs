/** dsh-session-release host 半的最小单元测试：用假 ctx 跑 apply，验证 handle 登记与释放。 */

import assert from 'node:assert/strict'

const { apply } = await import('./host.js')

function fakeCtx(values) {
  const provided = new Map()
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    get: (name) => values[name],
    on: (event, callback) => {
      listeners.set(event, callback)
      return () => { listeners.delete(event) }
    },
    effect: (setup) => {
      const cleanup = setup()
      cleanups.push(cleanup)
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
    provide: (name, value) => {
      provided.set(name, value)
      const cleanup = () => { provided.delete(name) }
      cleanups.push(cleanup)
      return cleanup
    },
    logger: { error() {}, warn() {} },
  }
  return {
    ctx,
    provided,
    emit: (event, payload) => { listeners.get(event)?.(payload) },
    dispose: () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup?.() },
  }
}

function bench() {
  const live = new Map()
  const sessions = new Map()
  const disposed = []
  const sessionsService = { get: (id) => sessions.get(id) }
  const agentsService = {
    get: (id) => live.get(id),
    async resume() {
      const agent = { id: 's1' }
      live.set(agent.id, agent)
      sessions.set(agent.id, { header: { id: agent.id } })
      return {
        agent,
        dispose: async () => {
          disposed.push(agent.id)
          live.delete(agent.id)
          sessions.delete(agent.id)
        },
      }
    },
    async create() {
      const agent = { id: 's2' }
      live.set(agent.id, agent)
      sessions.set(agent.id, { header: { id: agent.id } })
      return {
        agent,
        dispose: async () => {
          disposed.push(agent.id)
          live.delete(agent.id)
          sessions.delete(agent.id)
        },
      }
    },
  }
  const originalResume = agentsService.resume
  const originalCreate = agentsService.create
  const f = fakeCtx({ agents: agentsService, sessions: sessionsService })
  apply(f.ctx)
  return { ...f, live, sessions, disposed, agentsService, originalResume, originalCreate }
}

// 1. resume 返回的 handle 被登记，ready 为真，release 走 dispose 并摘掉会话。
{
  const b = bench()
  const handle = await b.agentsService.resume({})
  assert.equal(handle.agent.id, 's1')
  const service = b.provided.get('sessionRelease')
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
  const b = bench()
  await b.agentsService.create({})
  assert.equal(b.provided.get('sessionRelease').ready('s2'), true)
  assert.deepEqual(await b.provided.get('sessionRelease').release('s2'), { released: true })
  b.dispose()
}

// 3. 没登记 handle 的活会话：ready 为假，release 报 no-handle。
{
  const b = bench()
  b.live.set('s1', { id: 's1' })
  b.sessions.set('s1', { header: { id: 's1' } })
  const service = b.provided.get('sessionRelease')
  assert.equal(service.ready('s1'), false)
  assert.deepEqual(await service.release('s1'), { released: false, reason: 'no-handle' })
  b.dispose()
}

// 4. handle 与当前 agent 不一致（同一 id 换了 Agent）：ready 为假，release 报 stale-handle。
{
  const b = bench()
  await b.agentsService.resume({})
  const replacement = { id: 's1' }
  b.live.set('s1', replacement)
  const service = b.provided.get('sessionRelease')
  assert.equal(service.ready('s1'), false)
  assert.deepEqual(await service.release('s1'), { released: false, reason: 'stale-handle' })
  b.dispose()
}

// 5. 会话已冷：ready 为假，release 报 not-live。
{
  const b = bench()
  const service = b.provided.get('sessionRelease')
  assert.equal(service.ready('missing'), false)
  assert.deepEqual(await service.release('missing'), { released: false, reason: 'not-live' })
  b.dispose()
}

// 6. dispose 抛错时如实返回 dispose-failed。
{
  const b = bench()
  b.agentsService.resume = async () => ({
    agent: { id: 's1' },
    dispose: async () => { throw new Error('close failed') },
  })
  b.dispose()
  const f = fakeCtx({ agents: b.agentsService, sessions: { get: () => ({ header: { id: 's1' } }) } })
  apply(f.ctx)
  await b.agentsService.resume({})
  assert.deepEqual(await f.provided.get('sessionRelease').release('s1'), {
    released: false, reason: 'dispose-failed', message: 'close failed',
  })
  f.dispose()
}

// 7. 插件卸载后恢复原方法。
{
  const b = bench()
  b.dispose()
  assert.equal(b.agentsService.resume, b.originalResume)
  assert.equal(b.agentsService.create, b.originalCreate)
}

// 8. agent/disposed 会把登记表清掉，之后的 release 报 no-handle。
{
  const b = bench()
  await b.agentsService.resume({})
  b.emit('agent/disposed', { agent: b.live.get('s1') })
  assert.equal(b.provided.get('sessionRelease').ready('s1'), false)
  b.dispose()
}

console.log('dsh-session-release host: all checks passed')
