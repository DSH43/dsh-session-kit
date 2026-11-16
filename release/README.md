# dsh-session-release

给 `dsh-session-delete` 用的可选补丁。装上它，打开过的会话（还挂在 dsh Host 进程里的）也能直接删除，不用重启 dsh。不装，delete 就按原来的方式处理：409，提示重启后再删。

## 它解决什么

dsh 的 Web 侧没有「按 id 释放一条活会话」的接口。`session-controller` 调 `ctx.agents.create()/resume()` 时只取了 `.agent`，返回的 `AgentHandle` 连同 `dispose()` 一起丢了，所以插件从 `SessionStore`、`AgentRegistry` 都拿不回拆除入口。结果是：会话只要被打开过一次，就一直挂在 Host 进程里，直到进程退出。

本插件在 Host 进程内包一层 `ctx.agents.create/resume`，把 `AgentHandle` 按 session id 记下来，并提供 `sessionRelease` 服务：

- `ready(sessionId): boolean` —— 现在能不能释放（live、有 handle、handle 对应当前 agent）。
- `release(sessionId): Promise<{ released, reason? }>` —— 执行释放。

`release` 调 `handle.dispose()`，走 agent-loop 本来的拆除顺序：取消当前轮 → 等 idle → 卸 scope → 关写句柄（落盘）→ 从 `AgentRegistry` 和 `SessionStore` 摘除 → 发 `agent/disposed` 和 `session/disposed`。

## 装上之后

`dsh-session-delete` 的删除流程变成：

1. `sessionRelease.ready(id)` 为真才继续，否则保持原来的 409。
2. 归档（`stopActivity`），先停掉定时任务、后台任务、子 agent，并把行从侧栏隐藏。
3. `sessionRelease.release(id)`。
4. 释放成功就删日志目录、摘工作区记账、清归档/置顶、删投影缓存。
5. 释放失败就取消归档，返回 409，提示重启后再删。

第 2 步放在释放之前，是为了避免「刚释放完，定时任务又把会话拉起来」。

## 安装

本补丁是 `dsh-session-delete` 仓库里的子包 `release/`，单独装它才有完整功能。

从 GitHub 装（先按 delete 的 README 装基础版）：

```sh
dsh plugin --profile web add "github:DSH43/dsh-session-delete#main&path:/release"
```

本地装：

```sh
dsh plugin --profile web add "file:/Users/leeo/Documents/workspace-ds/plugin/dsh-session-delete/release"
```

改过 delete 插件源码时，`file:` 依赖是拷贝，要重新 add 一次才会刷新：

```sh
dsh plugin --profile web add "file:/Users/leeo/Documents/workspace-ds/plugin/dsh-session-delete"
```

也可以手动把包加进 profile 的 `package.json` 依赖和 `dsh.profile.bundles`，再 `pnpm install`。

`bundles` 里把 `dsh-session-release` 放在 `@deepseek-ai/dsh-base` 之后、`@deepseek-ai/dsh-web-app` 之前最稳，能把「客户端连上之前补丁已经接管」的窗口压到最小。

装完重启一次 `dsh web`。这次重启是为了让 Host 加载补丁；之后删除活会话都不再需要重启。

不想要完整功能时，`dsh plugin --profile web remove dsh-session-release` 就退回基础版。

## 验证

1. 打开任意会话，让它进入 live（侧栏打开过一次就算）。
2. 侧栏该会话行「…」→「删除会话」→ 确认。
3. 行当场消失，日志目录被删，不再弹「重启后再删」。

如果删除还是弹「重启后再删」，说明补丁没挂上：看 Host 日志有没有 `[dsh-session-release] host.js 加载失败`，再确认 profile 的 `bundles` 里有这一项。

## 边界

- 只覆盖本插件加载之后经 `ctx.agents.create/resume` 发布的 Agent。插件热重载会清空登记表，重载之前打开的会话退回「重启后再删」。
- `register()` 直接注册的 Agent（配置里的启动 Agent）没有 handle，不在覆盖范围，`ready()` 返回 false。
- `release` 会取消正在跑的轮次并丢弃排队中的 inbox，这是删除的语义。
- 删除当前正在查看的会话时，归档会先把界面切走，随后会话被释放；这是预期行为。
