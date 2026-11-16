/** dsh-session-delete host 半的单元测试：假 ctx + 假 HTTP，验证冷删、无补丁 409、有补丁释放后删盘三条路。 */

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const { apply } = await import('./host.js')

const SESSION_ID = 'session-1111'

function request(body) {
  const text = JSON.stringify(body)
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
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

async function bench({ release } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-delete-'))
  const sessionDir = join(home, 'sessions', '--proj--', SESSION_ID)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, 'session.lock'), '')
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, `${SESSION_ID}.json`), '{}')

  const live = new Set([SESSION_ID])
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
  const sessions = { get: (id) => (live.has(id) ? { header: { id } } : undefined) }
  const routes = []
  const values = {
    sessions,
    workspaceRegistry: registry,
    dshHomePath: () => home,
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    ...(release === undefined ? {} : { sessionRelease: release }),
  }
  const ctx = {
    get: (name) => values[name],
    effect: (setup) => { setup(); return () => {} },
    logger: { warn() {}, error() {} },
  }
  apply(ctx)
  assert.equal(routes.length, 1)
  async function call() {
    const res = response()
    routes[0].handler(request({ sessionId: SESSION_ID }), res)
    // 路由是 fire-and-forget：等 handleDelete 把响应写完。
    for (let tick = 0; tick < 200 && res.payload === undefined; tick++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.notEqual(res.payload, undefined, 'handler 应在超时前写完响应')
    return res
  }
  return { home, sessionDir, cacheDir, calls, live, values, call, cleanup: () => rm(home, { recursive: true, force: true }) }
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

// 1. 没有 dsh-session-release：活会话按老路 409，磁盘不动。
{
  const b = await bench()
  const res = await b.call()
  assert.equal(res.status, 409)
  assert.equal(res.payload.code, 'session/live')
  assert.equal(await exists(b.sessionDir), true)
  await b.cleanup()
}

// 2. 有补丁：归档 → 释放 → 删盘 + 摘账。
{
  const b = await bench()
  const order = []
  b.values.sessionRelease = {
    ready: () => true,
    async release(id) {
      order.push('release')
      b.live.delete(id)
      return { released: true }
    },
  }
  const res = await b.call()
  assert.equal(res.status, 200, JSON.stringify(res.payload))
  assert.deepEqual(order, ['release'])
  assert.equal(await exists(b.sessionDir), false)
  assert.deepEqual(b.calls.archived, [SESSION_ID])
  assert.deepEqual(b.calls.detached, [SESSION_ID])
  assert.deepEqual(b.calls.unarchived, [SESSION_ID])
  assert.deepEqual(b.calls.unpinned, [SESSION_ID])
  assert.equal(await exists(join(b.cacheDir, `${SESSION_ID}.json`)), false)
  await b.cleanup()
}

// 3. 有补丁但 ready 为假：409，并且不归档。
{
  const release = { ready: () => false, release: async () => ({ released: true }) }
  const b = await bench({ release })
  const res = await b.call()
  assert.equal(res.status, 409)
  assert.deepEqual(b.calls.archived, [])
  assert.equal(await exists(b.sessionDir), true)
  await b.cleanup()
}

// 4. 有补丁且释放失败：取消归档，409，磁盘不动。
{
  const release = { ready: () => true, release: async () => ({ released: false, reason: 'timeout' }) }
  const b = await bench({ release })
  const res = await b.call()
  assert.equal(res.status, 409)
  assert.match(res.payload.error, /timeout/)
  assert.deepEqual(b.calls.archived, [SESSION_ID])
  assert.deepEqual(b.calls.unarchived, [SESSION_ID])
  assert.equal(await exists(b.sessionDir), true)
  await b.cleanup()
}

// 5. 冷会话：不碰 release、不归档，直接删盘。
{
  let releaseCalls = 0
  const release = {
    ready: () => true,
    async release() { releaseCalls += 1; return { released: true } },
  }
  const b = await bench({ release })
  b.live.delete(SESSION_ID)
  const res = await b.call()
  assert.equal(res.status, 200)
  assert.equal(releaseCalls, 0)
  assert.deepEqual(b.calls.archived, [])
  assert.equal(await exists(b.sessionDir), false)
  await b.cleanup()
}

console.log('dsh-session-delete host: all checks passed')
