# dsh-session-delete

给 dsh Web 的会话行「…」菜单加一项**删除会话**。和归档不同，删除是真的删：

| 数据 | 位置 | 处理 |
| --- | --- | --- |
| 会话日志、写锁 | `$DSH_HOME/sessions/<项目>/<sessionId>/` | 整个目录删掉 |
| 工作区记账 | `$DSH_HOME/storages/workspace.json` 里的 `sessionIds` | 调工作区公开 API `detachSession` 摘掉 |
| 归档 / 置顶集合 | 同上 | 调注册表公开 API 摘掉 |
| 投影缓存 | `$DSH_HOME/storages/session_projcache/sessions/<sessionId>.json` | 连同 `.bak` 一起删 |
| 列表内存态 | 进程内 | 删除成功后客户端 `sessions.refresh()` |

不删：

- **附件**（`$DSH_HOME/attachments/`）：内容寻址、多会话共用，没有引用计数，删单个会话判断不了还有谁在用。
- **查询索引**：派生数据，下次读盘自行对账。

## 为什么是插件

它只依赖 dsh 的公开面：

- host：`webServer` 路由、`ctx.get('sessions')` 判活、`workspaceRegistry` 的
  `list()` / `detachSession()` / `unarchiveSession()` / `unpinSession()`、`dshHomePath()`、Node 的文件 API。
- client：`sidebar.workspaces.session.menu.item` slot、`ctx.get('sessions').refresh()`、`ctx.get('locale')` 的 `sessionDelete` 命名空间（菜单行和确认框中英双语，跟随界面语言）。

不 import 任何 dsh 内部模块、不改 dsh 源码，所以 dsh 升级不需要重打补丁。
`index.js` 是启动壳：host 加载失败只丢功能，不会把 dsh 启动拖死；client 注册失败
最坏是菜单里少一行。

唯一的例外是可选补丁 [`release/`](release/README.md)：它要在 Host 进程里包一层
`ctx.agents.create/resume` 才能拿到 `AgentHandle`，属于运行时接管，文档和边界都写在
那份 README 里。不装它，主插件的公开面依赖不变。

## 安装

### 基础版：只删冷会话

```bash
dsh plugin --profile web add "github:DSH43/dsh-session-delete#main"
```

本地开发用路径：

```bash
dsh plugin --profile web add "file:/Users/leeo/Documents/workspace-ds/plugin/dsh-session-delete"
```

改完重启一次 `dsh web`。

### 完整版：活会话也能删

基础版只处理磁盘上冷着的会话。想连打开过的会话一起删，再装仓库里的补丁包
[`release/`](release/README.md)：

```bash
dsh plugin --profile web add "github:DSH43/dsh-session-delete#main&path:/release"
```

本地：

```bash
dsh plugin --profile web add "file:/Users/leeo/Documents/workspace-ds/plugin/dsh-session-delete/release"
```

装完重启一次 `dsh web`。命令会把两个包写进 `~/.dsh/profiles/web/package.json`
的 dependencies 和 `dsh.profile.bundles`。顺手把 `dsh-session-release` 挪到
`@deepseek-ai/dsh-base` 之后、`@deepseek-ai/dsh-web-app` 之前，能把「客户端连上之前
补丁已经接管」的窗口压到最小；不挪也能用。

没装补丁，或者补丁这次没登记到某条会话的 handle，删除就回到 409
「重启 dsh 后再删」，行为和装补丁之前一样。

## /clear 命令

输入框里敲 `/clear`，等于在当前工作区开一条新的空白会话（走 `uiWorkspace.startSession()`），
当前这条留在侧栏，随时能回去。

它清不掉当前会话本身的历史：dsh 的会话日志是 append-only，活着的会话还被宿主进程持有，
没有「清空单条会话历史」的接口。要删掉整条会话，用菜单里的删除（装了 `release/` 补丁后活会话也能删）。

## 快捷键

会话行「…」菜单打开后：

- 按 `D` 等于点「删除会话」，直接弹确认框；
- 确认框里确认按钮自动获得焦点，按空格即确认删除（Esc 或点遮罩取消）。

Ctrl / Cmd / Alt 组合键不拦截，输入框里按 D 也不触发。

## 活会话：可选补丁 dsh-session-release

dsh 没有「结束会话」的按钮：打开过的会话会一直留在 Host 进程的 live store 里，
`SessionStore` 和 `AgentRegistry` 都没有按 id 释放它的公开接口。默认情况下插件只删
磁盘上冷着的会话，还挂在进程里的一律拒绝（409 `session/live`），客户端提示
「重启 dsh 后再删」。

装上配套的 [`release/`](release/README.md) 补丁包之后，活会话也能
当场删掉，不用重启：

1. `sessionRelease.ready(id)` 为真才继续，否则回到 409。
2. 归档（`stopActivity`）：停掉这条会话的定时任务、后台任务、子 agent，并把行从侧栏隐藏。
3. `sessionRelease.release(id)`：取消当前轮、等 idle、关写句柄、从 `AgentRegistry` 和
   `SessionStore` 摘除。
4. 释放成功就照常删日志目录、摘工作区记账、清归档/置顶、删投影缓存。
5. 释放失败就取消归档，返回 409。

没装补丁，或者补丁这次没能登记到这条会话的 handle，行为与以前完全一致。

## 归档优先的理由

定时任务会把会话重新拉起来：如果先释放再删盘，中间这条会话可能被定时任务唤醒，
重新拿回写句柄，删除就删到一半。所以删除流程是「先归档停活、再释放、最后删盘」。
归档同时会把当前正在查看的会话切走，避免删掉界面正在用的那条。

## 谁能调这个接口

路由是 `webServer.register` 注册的裸路由，没有 dsh 那层鉴权，所以插件自己挡两道：

- `Sec-Fetch-Site` 必须是 `same-origin`（或没有这个头，本机进程用 curl 直连）。
  `cross-site`、`same-site` 一律 403。
- `Content-Type` 必须是 `application/json`，否则 415。跨站表单发不出这个类型。

两条合起来，只有 dsh 自己的页面能调。

## 限制

- 没装 `release/` 补丁包时，还挂在当前 dsh 进程里的会话删不了，要重启 dsh 再删。
- 装了补丁但补丁热重载过：重载之前打开的会话回到「重启后再删」，重载之后打开的可以正常删。
- 多进程场景（CLI 和 Web 同时开）：插件只认自己所在进程的 live store。另一个进程
  里活着的会话在它看来是冷的，会被连磁盘一起删掉，那个进程随后落盘报错。同时开着
  两个 dsh 时别用这个功能。
- Session id 只做字符白名单校验（允许裸 UUID 的老会话），斜杠、点开头这类路径穿越
  写法一律拒绝。
