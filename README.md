# dsh-session-kit

会话工具包：把原来三个包合成一个。

| 能力 | 原来的包 | 现在 |
| --- | --- | --- |
| 删除会话（冷会话） | `dsh-session-delete` | 本插件 |
| 活会话释放后删除 | `dsh-session-release`（delete 的可选补丁） | 本插件，默认就有 |
| 跑完系统通知 | `dsh-session-notify` | 本插件 |
| 请求被拒后压缩重试 | — | 本插件（`recovery.js`） |

安装只要一个 bundle，Host 侧同时挂出 `sessionPurge` / `sessionRelease` 两个服务，
浏览器侧注册「删除会话」菜单、`/clear` 和完成通知。

## 删除会话

会话行「…」菜单里多一项**删除会话**。和归档不同，删除是真的删：

| 数据 | 位置 | 处理 |
| --- | --- | --- |
| 会话日志、写锁 | `$DSH_HOME/sessions/<项目>/<sessionId>/` | 整个目录删掉 |
| 工作区记账 | `$DSH_HOME/storages/workspace.json` 里的 `sessionIds` | 调工作区公开 API `detachSession` 摘掉 |
| 归档 / 置顶集合 | 同上 | 调注册表公开 API 摘掉 |
| 投影缓存 | `$DSH_HOME/storages/session_projcache/sessions/<sessionId>.json` | 连同 `.bak` 一起删 |
| 列表内存态 | 进程内 | 删除成功后客户端 `sessions.refresh()` |

不删附件（内容寻址、多会话共用）和查询索引（派生数据，下次读盘自行对账）。

菜单打开后按 `D` 等于点这一行；确认框里确认按钮自动获得焦点，空格确认，Esc 或点遮罩取消。
Ctrl / Cmd / Alt 组合键不拦截，输入框里按 D 也不触发。

### 活会话不用重启了

dsh Web 侧没有「按 id 释放活会话」的接口：`session-controller` 调
`ctx.agents.create()/resume()` 时只取了 `.agent`，`AgentHandle` 连同 `dispose()`
一起丢了，于是打开过的会话一直挂在 Host 进程里。

本插件在 Host 进程内包一层 `ctx.agents.create/resume`，把 handle 按 session id
记下来，删除时：

1. 先归档（`stopActivity`）：停掉这条会话的定时任务、后台任务、子 agent，行从侧栏隐藏；
2. `handle.dispose()`：取消当前轮、等 idle、关写句柄（落盘）、从 `AgentRegistry`
   和 `SessionStore` 摘除；
3. 释放成功才删日志目录、摘工作区记账、清归档/置顶、删投影缓存；
4. 释放失败就取消归档，返回 409「重启 dsh 后再删」。

先归档再释放，是为了避免「刚释放完，定时任务又把会话拉起来」的竞态。

接管不到 handle 的会话照旧拒绝：插件加载之前就打开过的，以及 `register()`
直接注册的启动 Agent。这时删除会提示重启 dsh 后再删。

登记表挂在进程上、按 `ctx.agents` 分桶，插件热重载不会丢。改插件源码、换
profile 之后，活会话仍然能直接释放，不用重启。

## 请求被拒后的恢复

网关把上游的「不读这个请求体」一律报成 `400 invalid_request_error`，不说是不是
上下文超长。这种请求每轮重发都一样，会话会卡死。插件在 `agent/request-error`
里接住：请求里没有还没卸载的图片时，用公开的 `ctx.compaction.compactIfNeeded`
强制压一次历史再重试，每轮一次，agent 回到 idle 后重置。

标准溢出码归 compaction-basic 处理，图片被拒归 compaction-image-offload，
这里都不抢。

## Host 服务

两个服务挂在 Cordis 上，同进程的其他插件直接 `ctx.get`：

```js
const purge = ctx.get('sessionPurge')
if (purge?.canPurge(sessionId) === true) {
  const { removed, detached, released } = await purge.purge(sessionId)
}
```

| 服务 | 成员 | 说明 |
| --- | --- | --- |
| `sessionPurge` | `canPurge(id)` | 现在能不能删：id 合法，并且会话不在 Host 进程里，或能释放它 |
| | `purge(id)` | 执行删除，返回 `{ removed, detached, released }` |
| `sessionRelease` | `ready(id)` | live、有 handle、handle 对应当前 agent |
| | `release(id)` | 释放活会话，返回 `{ released, reason? }` |

`purge` 拒绝时抛 `SessionPurgeError`，`code` 是稳定契约：

- `session/invalid-id`：id 不合法，磁盘没动；
- `session/live`：会话还挂在 Host 进程里且释放不了，磁盘没动。

抛出时日志还没删，调用方可以安全地退回归档。同一条会话的并发调用会串行化。

## 完成通知

盯每个会话的 `running` 状态。从「在跑」变成「停了」、且页面不在前台，就发一条系统通知：

- 标题是会话标题，副标题是「跑完了 · 点一下回到这个会话」；
- 点通知：把窗口拉到前面，并打开那个会话；
- 子代理会话不弹（一次长任务里会停几十次，成果体现在父会话那一条上）；
- 启动时已经停着的会话不弹，只当基线。

通知权限：桌面壳（Electron）默认已授予；浏览器第一次需要授权，插件会在你第一次点界面时问一次。

## /clear

输入框里敲 `/clear`，在当前工作区开一条新的空白会话，当前这条留在侧栏。
dsh 的会话日志是 append-only，没有「清空单条会话历史」的接口，能做的语义就是换一条接着聊。

## 安装

从 GitHub 装：

```bash
dsh plugin --profile web add "github:DSH43/dsh-session-kit#main"
```

本地开发用路径：

```bash
dsh plugin --profile web add "file:/Users/leeo/Documents/workspace-ds/plugin/dsh-session-kit"
```

`file:` 依赖是拷贝，改完源码要重新 add 一次（或 `pnpm install`）才会进 profile。

装完重启一次 `dsh web`。原来的 `dsh-session-delete`、`dsh-session-release`、
`dsh-session-notify` 三个包要先移出 profile，避免菜单里出现两个删除入口。

## 谁能调删除接口

路由是裸路由，插件自己挡两道：

- `Sec-Fetch-Site` 必须是 `same-origin`（或没有这个头，本机进程用 curl 直连）；
- `Content-Type` 必须是 `application/json`。

## 限制

- 只有经 `ctx.agents.create/resume` 发布的 Agent 才有 handle；插件加载前就已打开、或 `register()` 直接注册的启动 Agent，要重启 dsh 才能删。
- 多进程场景（CLI 和 Web 同时开）：插件只认自己进程的 live store，另一个进程里活着的
  会话会被当成冷会话连磁盘删掉。同时开两个 dsh 时别用删除。
- Session id 只做字符白名单校验（允许裸 UUID 的老会话），路径穿越写法一律拒绝。

## 开发自检

```sh
node test-host.mjs    # 假 ctx + 假 HTTP：释放、删盘、服务、409 分支
node test-client.mjs  # 假浏览器环境：通知判定、菜单注册、/clear 注册
```