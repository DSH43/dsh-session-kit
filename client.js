/**
 * dsh-session-kit —— client 半。把三件会话事并进一个浏览器模块：
 *
 *  1. 会话行「...」菜单的「删除会话」（order 900，排在可逆操作后面）；
 *  2. /clear：在当前工作区开一条新的空白会话；
 *  3. 会话跑完弹一条系统通知（仅页面不在前台时，子代理会话不弹）。
 *
 * 约定和同目录其它插件一致：只走公开的 client 服务（slots / sessions / uiSession /
 * uiWorkspace / locale / commandUi），不 import 任何 dsh 模块。dsh 升级改了服务名，
 * 最坏结果是少一行菜单或通知不弹，不影响启动和其它功能。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-kit',
  factory: function (require) {
    var React = require('react')
    var el = React.createElement
    var useEffect = React.useEffect
    var useRef = React.useRef

    /** dsh locale 命名空间：文案由 dsh 按当前语言解析，切换语言时重渲染。 */
    var NS = 'sessionKit'
    var STRINGS = {
      zh: {
        menu: '删除会话',
        title: '永久删除此会话？',
        body: '“{title}”的会话日志、工作区记录和投影缓存会一起删除，无法恢复。只想移出列表的话用归档。',
        cancel: '取消',
        confirm: '永久删除',
        live: '“{title}”还挂在 dsh 进程里，现在删不掉。重启 dsh 之后它就变成磁盘上的冷会话，那时再删就干净了。',
        failed: '删除失败：{message}',
        unknown: '未知错误',
        clearLabel: '清空当前对话',
        clearDescription: '在当前工作区开一条空白会话；当前这条留在侧栏，随时能回去',
        notifyBody: '跑完了 · 点一下回到这个会话',
        notifyUntitled: '未命名会话',
      },
      en: {
        menu: 'Delete session',
        title: 'Permanently delete this session?',
        body: 'The log for “{title}”, its workspace record, and its projection cache will be deleted. This cannot be undone. Archive instead if you only want it out of the list.',
        cancel: 'Cancel',
        confirm: 'Delete permanently',
        live: '“{title}” is still held by the running dsh process, so it cannot be deleted now. Restart dsh and it becomes a cold session on disk — delete it then.',
        failed: 'Delete failed: {message}',
        unknown: 'unknown error',
        clearLabel: 'Clear conversation',
        clearDescription: 'Start a blank session in this workspace; the current one stays in the sidebar',
        notifyBody: 'Finished · click to return to this session',
        notifyUntitled: 'Untitled session',
      },
    }

    /** 没有 locale 服务时的兜底翻译，按文档语言选词典。 */
    function fallbackT(key, params) {
      var lang = typeof document !== 'undefined' && String(document.documentElement.lang || '').indexOf('zh') === 0 ? 'zh' : 'en'
      var dict = STRINGS[lang]
      var template = dict[key] !== undefined ? dict[key] : STRINGS.zh[key]
      if (typeof template !== 'string') return ''
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, function (_, name) {
        return params[name] !== undefined ? String(params[name]) : ''
      })
    }

    function injectStyles() {
      var id = 'dsh-session-kit/styles'
      if (document.getElementById(id) !== null) return
      var style = document.createElement('style')
      style.id = id
      style.textContent = [
        // 几何跟 dsh 的 MenuItemButton 逐项对齐：min-height 34、padding 6/8、gap 6、图标 14。
        '.dsk-item{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;',
        '  padding:6px 8px;border:0;border-radius:var(--dsw-radius-md,8px);background:none;',
        '  color:var(--dsw-alias-state-error-primary,#f2555a);',
        '  font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}',
        '.dsk-item:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f2555a) 14%,transparent)}',
        '.dsk-icon{display:inline-flex;flex:none;width:14px;height:14px;align-items:center;justify-content:center}',
        '.dsk-icon svg{width:14px;height:14px}',
        '.dsk-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dsk-key{flex:none;font-size:11px;line-height:16px;padding:0 5px;border-radius:4px;',
        '  border:1px solid var(--dsw-alias-border-primary,#3a3a3a);color:var(--dsw-alias-label-tertiary,#8b8b8b)}',
        '.dsk-overlay{position:fixed;inset:0;z-index:2147483600;display:flex;align-items:center;',
        '  justify-content:center;background:rgba(0,0,0,.45)}',
        '.dsk-card{width:min(440px,90vw);box-sizing:border-box;padding:20px;border-radius:12px;',
        '  background:var(--dsw-alias-bg-elevated,#232323);color:var(--dsw-alias-label-primary,#ededed);',
        '  box-shadow:0 12px 40px rgba(0,0,0,.45);font-size:13px;line-height:1.6}',
        '.dsk-card h2{margin:0 0 10px;font-size:15px;font-weight:600}',
        '.dsk-card p{margin:0;color:var(--dsw-alias-label-secondary,#b8b8b8)}',
        '.dsk-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}',
        '.dsk-btn{padding:6px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-primary,#3a3a3a);',
        '  background:none;color:inherit;font:inherit;cursor:pointer}',
        '.dsk-btn:hover{background:rgba(255,255,255,.06)}',
        // 焦点环跟按钮自身的边框同色，不要浏览器默认的蓝色 outline。
        '.dsk-btn:focus{outline:none}',
        '.dsk-btn:focus-visible{outline:2px solid var(--dsw-alias-border-primary,#3a3a3a);outline-offset:2px}',
        '.dsk-btn.dsk-danger:focus-visible{outline-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f2555a) 45%,transparent)}',
        '.dsk-btn.dsk-danger{color:var(--dsw-alias-state-error-primary,#f2555a);',
        '  border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f2555a) 45%,transparent)}',
      ].join('\n')
      document.head.appendChild(style)
    }

    /** 自建确认框：返回 Promise<boolean>，Escape / 点遮罩算取消。 */
    function confirmDialog(options) {
      return new Promise(function (resolve) {
        var overlay = document.createElement('div')
        overlay.className = 'dsk-overlay'
        var card = document.createElement('div')
        card.className = 'dsk-card'
        card.setAttribute('role', 'dialog')
        card.setAttribute('aria-modal', 'true')

        var heading = document.createElement('h2')
        heading.textContent = options.title
        var body = document.createElement('p')
        body.textContent = options.body

        var actions = document.createElement('div')
        actions.className = 'dsk-actions'
        var cancel = document.createElement('button')
        cancel.type = 'button'
        cancel.className = 'dsk-btn'
        cancel.textContent = options.cancelLabel
        var confirm = document.createElement('button')
        confirm.type = 'button'
        confirm.className = 'dsk-btn dsk-danger'
        confirm.textContent = options.confirmLabel

        function settle(value) {
          document.removeEventListener('keydown', onKey)
          overlay.remove()
          resolve(value)
        }
        function onKey(event) {
          if (event.key === 'Escape') settle(false)
        }

        cancel.addEventListener('click', function () { settle(false) })
        confirm.addEventListener('click', function () { settle(true) })
        overlay.addEventListener('click', function (event) {
          if (event.target === overlay) settle(false)
        })
        document.addEventListener('keydown', onKey)

        actions.appendChild(cancel)
        actions.appendChild(confirm)
        card.appendChild(heading)
        card.appendChild(body)
        card.appendChild(actions)
        overlay.appendChild(card)
        document.body.appendChild(overlay)
        confirm.focus()
      })
    }

    /** 与 dsh ui-primitives 的 IconTrashOutlineRegular 同一份画稿（16px / 1px 描边）。 */
    function trashIcon() {
      var stroke = 'currentColor'
      return el('svg', {
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': 'true', strokeWidth: 1,
      },
      el('path', { d: 'M1.28149 3.88831H14.7187', stroke: stroke }),
      el('path', { d: 'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833', stroke: stroke }),
      el('path', { d: 'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831', stroke: stroke }),
      el('path', { d: 'M6.44946 6.98926V11.1238', stroke: stroke }),
      el('path', { d: 'M9.55054 6.98926V11.1238', stroke: stroke }))
    }

    /**
     * 该不该弹通知。上一轮在跑、这一轮停了、还不是子代理会话。
     * 第一次观测到的会话（previous 为 undefined）不弹，避免启动时把历史里所有
     * 停着的会话重放一遍。
     */
    function shouldNotify(previous, current, child) {
      if (child) return false
      return previous === true && current === false
    }

    /** Notification 构造器；环境里没有通知 API 时是 undefined。 */
    function notificationCtor() {
      return typeof Notification === 'undefined' ? undefined : Notification
    }

    /** 页面在前台（有焦点）。最小化、切到别的 app、隐藏窗口都算不在前台。 */
    function isFocused() {
      if (typeof document === 'undefined' || typeof document.hasFocus !== 'function') return true
      return document.hasFocus() === true
    }

    /**
     * 申请通知权限。浏览器只允许在用户手势里弹权限框，所以挂一次性 pointerdown，
     * 等用户第一次点界面时再问；Electron 的桌面壳默认已授予，这一步直接跳过。
     */
    function ensurePermission() {
      var Ctor = notificationCtor()
      if (Ctor === undefined || typeof document === 'undefined') return
      if (Ctor.permission === 'granted' || Ctor.permission === 'denied') return
      var ask = function () {
        try { void Ctor.requestPermission() } catch (error) { /* 浏览器不支持或用户拒绝：安静失败 */ }
      }
      document.addEventListener('pointerdown', ask, { once: true, capture: true })
    }

    /**
     * 发一条通知。
     * @param title - 会话标题，系统通知里加粗显示的那一行。
     * @param body - 副标题文案。
     * @param onClick - 点通知后的动作。
     */
    function showNotification(title, body, onClick) {
      var Ctor = notificationCtor()
      if (Ctor === undefined || Ctor.permission !== 'granted') return
      try {
        var notification = new Ctor(title, { body: body })
        notification.onclick = function () {
          try { onClick() } finally {
            try { notification.close() } catch (error) { /* 已经被系统收走 */ }
          }
        }
      } catch (error) {
        // 未签名的桌面包、被系统策略禁用的浏览器：通知发不出去不影响会话本身。
      }
    }

    return {
      name: 'dsh-session-kit',
      inject: ['slots', 'sessions', 'uiSession'],
      apply: function (ctx) {
        // locale 先注册：菜单行和通知共用同一个命名空间。
        var locale = ctx.get('locale')
        var t = fallbackT
        var hasLocale = locale !== undefined && locale !== null && typeof locale.register === 'function'
        if (hasLocale) {
          try { locale.register(NS, STRINGS) } catch (e) { /* 已注册（HMR 重挂）就沿用现有词典 */ }
          if (typeof locale.bind === 'function') t = locale.bind(NS)
        }

        var slots = ctx.get('slots')
        if (slots !== undefined && slots !== null) {
          injectStyles()

          /** 注册 /clear：客户端命令，跑起来就是 uiWorkspace.startSession()。 */
          function installClearCommand(ctx) {
            if (typeof ctx.inject !== 'function') return
            ctx.inject(['commandUi', 'uiWorkspace'], function (scope) {
              var commands = scope.get('commandUi')
              var workspace = scope.get('uiWorkspace')
              if (commands === undefined || commands === null) return
              if (workspace === undefined || workspace === null) return
              var locale = scope.get('locale')
              var translate = locale !== undefined && locale !== null && typeof locale.bind === 'function'
                ? locale.bind(NS)
                : fallbackT
              scope.effect(function () {
                return commands.register({
                  name: 'clear',
                  label: function () { return translate('clearLabel') },
                  description: function () { return translate('clearDescription') },
                  available: function () { return true },
                  ui: {
                    kind: 'action',
                    run: function () { workspace.startSession() },
                  },
                })
              }, 'dsh-session-kit: /clear')
            })
          }

          function requestDelete(sessionId) {
            return fetch('/plugins/dsh-session-kit/delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sessionId: sessionId }),
            }).then(function (response) {
              return response.json().catch(function () { return {} }).then(function (data) {
                return { ok: response.ok, status: response.status, data: data }
              })
            })
          }

          function refreshSessions() {
            var sessions = ctx.get('sessions')
            if (sessions !== undefined && typeof sessions.refresh === 'function') void sessions.refresh()
          }

          function failureText(t, result) {
            var message = result.data && (result.data.error || result.data.message)
            return t('failed', { message: message || t('unknown') })
          }

          /** 菜单里按 D 等于点这一行；确认框里的确认按钮自带焦点，空格即确认。 */
          function useDeleteShortcut(onSelect) {
            var fired = useRef(false)
            useEffect(function () {
              function onKeyDown(event) {
                if (fired.current === true || event.defaultPrevented === true) return
                if (event.ctrlKey === true || event.metaKey === true || event.altKey === true) return
                if (String(event.key).toLowerCase() !== 'd') return
                var target = event.target
                var tag = target != null && typeof target.tagName === 'string' ? target.tagName.toLowerCase() : ''
                if (tag === 'input' || tag === 'textarea' || tag === 'select') return
                if (target != null && target.isContentEditable === true) return
                fired.current = true
                event.preventDefault()
                event.stopPropagation()
                onSelect()
              }
              document.addEventListener('keydown', onKeyDown, true)
              return function () { document.removeEventListener('keydown', onKeyDown, true) }
            }, [])
          }

          function DeleteSessionMenuItem(props) {
            var t = props != null && typeof props.t === 'function' ? props.t : fallbackT
            var setMenuOpen = props.useMenuOpenState()[1]
            function onSelect() {
              setMenuOpen(false)
              var title = props.displayTitle || props.sessionId
              void confirmDialog({
                title: t('title'), body: t('body', { title: title }),
                cancelLabel: t('cancel'), confirmLabel: t('confirm'),
              }).then(function (confirmed) {
                if (!confirmed) return
                return requestDelete(props.sessionId).then(function (result) {
                  if (result.ok) {
                    refreshSessions()
                    return
                  }
                  // 还挂在 dsh 进程里：只提示，不硬删。
                  if (result.status === 409 && result.data && result.data.code === 'session/live') {
                    window.alert(t('live', { title: title }))
                    return
                  }
                  window.alert(failureText(t, result))
                }).catch(function (error) {
                  window.alert(t('failed', { message: String(error) }))
                })
              })
            }
            useDeleteShortcut(onSelect)
            return el('button', {
              type: 'button',
              role: 'menuitem',
              className: 'dsk-item',
              title: t('menu'),
              'aria-keyshortcuts': 'D',
              onClick: onSelect,
            },
            el('span', { className: 'dsk-icon' }, trashIcon()),
            el('span', { className: 'dsk-label' }, t('menu')),
            el('span', { className: 'dsk-key', 'aria-hidden': 'true' }, 'D'))
          }

          slots.inject('sidebar.workspaces.session.menu.item', function () {
            var options = { name: 'sidebar.workspaces.session.menu.item', id: 'dsh-session-kit', order: 900 }
            if (hasLocale) options.locale = NS
            return slots.register(options, DeleteSessionMenuItem)
          })

          // /clear：清空当前对话 = 在当前工作区开一条新的空白会话，旧会话留在侧栏。
          // dsh 没有「清空单条会话历史」的接口：日志是 append-only，活着的会话还被宿主
          // 持有，能做的语义就是换一条新会话接着聊。
          installClearCommand(ctx)
        }

        // 通知：跑完一条后台会话就弹，点一下回到那条会话。
        var uiSession = ctx.get('uiSession')
        var sessions = ctx.get('sessions')
        var status = uiSession !== undefined && uiSession !== null ? uiSession.sessionStatus : undefined
        if (status === undefined || status === null || sessions === undefined || sessions === null) return

        ensurePermission()

        /** 上一次观测到的 running，按会话 id 记。 */
        var previous = new Map()
        status.getSnapshot().forEach(function (entry, id) {
          if (entry.running !== undefined) previous.set(id, entry.running)
        })

        /** 点通知：回到那个会话。uiWorkspace 懒取，避免把整个 ui 栈写进 inject。 */
        function openSession(sessionId) {
          var workspace = ctx.get('uiWorkspace')
          if (workspace !== undefined && workspace !== null && typeof workspace.openSession === 'function') {
            workspace.openSession(sessionId)
          }
          try { window.focus() } catch (error) { /* 桌面壳里由系统决定 */ }
        }

        function notifyFinished(sessionId, row) {
          var title = row !== undefined && typeof row.displayTitle === 'string' && row.displayTitle !== ''
            ? row.displayTitle
            : t('notifyUntitled')
          showNotification(title, t('notifyBody'), function () { openSession(sessionId) })
        }

        ctx.effect(function () {
          return status.subscribe(function () {
            var next = status.getSnapshot()
            next.forEach(function (entry, id) {
              if (entry.running === undefined) return
              var row = sessions.list.getSnapshot().byId[id]
              if (row === undefined) {
                previous.set(id, entry.running)
                return
              }
              var child = row.parentId !== undefined && row.parentId !== null
              if (!isFocused() && shouldNotify(previous.get(id), entry.running, child)) notifyFinished(id, row)
              previous.set(id, entry.running)
            })
          })
        }, 'dsh-session-kit: running transitions')
      },
    }
  },
})