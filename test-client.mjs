/**
 * dsh-session-kit client 半的自检：不渲染界面，确认模块能装进浏览器模块加载器，
 * 菜单 / /clear / 通知三块都按约定挂上，通知判定规则正确：
 *
 *   - running 从 true 变 false、页面不在前台 → 弹，标题是会话标题；
 *   - 页面在前台 → 不弹；
 *   - 子代理会话（有 parentId）→ 不弹；
 *   - 第一次观测到就已经停着的会话 → 不弹；
 *   - 点通知 → 调 uiWorkspace.openSession(id) 并 window.focus()。
 *
 * 跑法：node test-client.mjs
 */

import assert from 'node:assert/strict'

/** 一次 apply 之后，测试能操作的那一套假环境。 */
async function boot({ focused = false, permission = 'granted', rows = {}, withLocale = true } = {}) {
  const state = {
    notifications: [],
    opened: [],
    focuses: 0,
    snapshots: new Map(),
    listeners: [],
    slots: [],
    commands: [],
  }

  for (const [id, row] of Object.entries(rows)) {
    state.snapshots.set(id, { running: row.running ?? false, pendingInteraction: undefined, completionUnread: false })
  }

  class FakeNotification {
    static permission = permission
    static requestPermission() { return Promise.resolve(permission) }
    constructor(title, options) {
      this.title = title
      this.options = options
      this.onclick = undefined
      this.closed = false
      state.notifications.push(this)
    }
    close() { this.closed = true }
  }

  globalThis.Notification = FakeNotification
  globalThis.document = {
    documentElement: { lang: 'zh-CN' },
    hasFocus: () => focused,
    addEventListener() {},
    getElementById: () => null,
    head: { appendChild() {} },
    createElement: () => ({ id: '', textContent: '' }),
    body: { appendChild() {} },
  }
  globalThis.window = { focus() { state.focuses += 1 } }

  const services = {
    uiSession: {
      sessionStatus: {
        getSnapshot: () => state.snapshots,
        subscribe(listener) {
          state.listeners.push(listener)
          return () => { state.listeners = state.listeners.filter(other => other !== listener) }
        },
      },
    },
    sessions: {
      list: { getSnapshot: () => ({ phase: 'ready', byId: rows }) },
      refresh() {},
    },
    uiWorkspace: {
      openSession: (id) => { state.opened.push(id) },
      startSession() {},
    },
    slots: {
      inject(name, callback) { callback() },
      register(options, component) {
        state.slots.push({ options, component })
        return () => {}
      },
    },
    commandUi: {
      register(options) {
        state.commands.push(options)
        return () => {}
      },
    },
  }
  if (withLocale) {
    services.locale = { register() {}, bind: () => key => key }
  }

  const ctx = {
    get: (name) => services[name],
    effect(fn) { return fn() },
    inject(deps, callback) {
      if (deps.every((dep) => services[dep] !== undefined)) callback(ctx)
    },
  }

  return { state, ctx, services }
}

const factory = await (async () => {
  let captured
  globalThis.window = {
    __ModuleLoader__: {
      load(registration) {
        assert.equal(registration.id, 'dsh-session-kit', '模块 id 必须等于包名')
        captured = registration.factory(() => ({
          createElement() {},
          useEffect() {},
          useRef() { return { current: false } },
        }))
      },
    },
  }
  await import('./client.js')
  return captured
})()

assert.equal(factory.name, 'dsh-session-kit', 'factory 必须返回带 name 的模块')
assert.deepEqual(factory.inject, ['slots', 'sessions', 'uiSession'], 'inject 声明菜单和通知要用的服务')
assert.equal(typeof factory.apply, 'function', 'factory 必须返回 apply')

/** 让监听器跑一轮。 */
function tick(state) {
  for (const listener of [...state.listeners]) listener()
}

// 1. 后台 + 从跑到停 → 弹一条，标题是会话标题
{
  const { state, ctx } = await boot({
    focused: false,
    rows: { s1: { displayTitle: '修复登录', running: true } },
  })
  factory.apply(ctx)
  assert.equal(state.notifications.length, 0, 'apply 时就把在跑的会话当成基线，不预先弹')

  state.snapshots.set('s1', { running: false })
  tick(state)
  assert.equal(state.notifications.length, 1, '后台停了一个会话，应该弹一条')
  assert.equal(state.notifications[0].title, '修复登录')
  assert.equal(state.notifications[0].options.body, 'notifyBody')
}

// 2. 前台 → 不弹
{
  const { state, ctx } = await boot({
    focused: true,
    rows: { s1: { displayTitle: '修复登录', running: true } },
  })
  factory.apply(ctx)
  state.snapshots.set('s1', { running: false })
  tick(state)
  assert.equal(state.notifications.length, 0, '人在窗口前面，不该打扰')
}

// 3. 子代理会话 → 不弹
{
  const { state, ctx } = await boot({
    focused: false,
    rows: { child: { displayTitle: '子代理', running: true, parentId: 's1' } },
  })
  factory.apply(ctx)
  state.snapshots.set('child', { running: false })
  tick(state)
  assert.equal(state.notifications.length, 0, '子代理跑完不弹，避免长任务刷屏')
}

// 4. 第一次观测到就已经停着 → 不弹
{
  const { state, ctx } = await boot({
    focused: false,
    rows: { s2: { displayTitle: '旧会话', running: false } },
  })
  factory.apply(ctx)
  tick(state)
  assert.equal(state.notifications.length, 0, '启动时不该把历史里所有停着的会话重放一遍')
}

// 5. 再跑一轮只弹一次；点通知回到那个会话
{
  const { state, ctx } = await boot({
    focused: false,
    rows: { s3: { displayTitle: '跑测试', running: true } },
  })
  factory.apply(ctx)
  state.snapshots.set('s3', { running: false })
  tick(state)
  tick(state)
  assert.equal(state.notifications.length, 1, '状态没再变化，不该重复弹')

  state.notifications[0].onclick()
  assert.deepEqual(state.opened, ['s3'], '点通知要打开对应会话')
  assert.equal(state.notifications[0].closed, true, '点过之后通知要关掉')
  assert.equal(state.focuses, 1, '点通知要把窗口拉到前面')
}

// 6. 没有通知权限 → 不弹，也不抛错
{
  const { state, ctx } = await boot({
    focused: false,
    permission: 'denied',
    rows: { s4: { displayTitle: '不许弹', running: true } },
  })
  factory.apply(ctx)
  state.snapshots.set('s4', { running: false })
  tick(state)
  assert.equal(state.notifications.length, 0, '权限被拒时安静跳过')
}

// 7. 一次跑多个会话：各自一条，标题不串
{
  const { state, ctx } = await boot({
    focused: false,
    rows: {
      a: { displayTitle: '会话 A', running: true },
      b: { displayTitle: '会话 B', running: true },
    },
  })
  factory.apply(ctx)
  state.snapshots.set('a', { running: false })
  state.snapshots.set('b', { running: false })
  tick(state)
  assert.deepEqual(state.notifications.map(n => n.title).sort(), ['会话 A', '会话 B'])
}

// 8. 菜单和 /clear 都注册上了
{
  const { state, ctx } = await boot({ rows: {} })
  factory.apply(ctx)
  assert.equal(state.slots.length, 1, '会话行菜单应注册一项')
  assert.equal(state.slots[0].options.name, 'sidebar.workspaces.session.menu.item')
  assert.equal(state.slots[0].options.id, 'dsh-session-kit')
  assert.equal(state.slots[0].options.order, 900)
  assert.equal(state.slots[0].options.locale, 'sessionKit')
  assert.equal(typeof state.slots[0].component, 'function', '菜单项应是一个 React 组件')

  assert.equal(state.commands.length, 1, '/clear 应注册一条客户端命令')
  assert.equal(state.commands[0].name, 'clear')
  assert.equal(state.commands[0].ui.kind, 'action')
}

// 9. 没有 locale 服务时走兜底中文文案
{
  const { state, ctx } = await boot({
    withLocale: false,
    focused: false,
    rows: { s5: { displayTitle: '兜底', running: true } },
  })
  factory.apply(ctx)
  state.snapshots.set('s5', { running: false })
  tick(state)
  assert.equal(state.notifications.length, 1)
  assert.equal(state.notifications[0].options.body, '跑完了 · 点一下回到这个会话')
}

console.log('dsh-session-kit client: all checks passed')