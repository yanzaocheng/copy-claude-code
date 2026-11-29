# copy-claude-code 架构说明

本文是代码的地图：有哪些部分、各管什么、彼此怎么连接，以及改代码时要守住的约定。具体数值、事故经过和实测数据写在提交说明和代码注释里，这里不重复。代码变了，这里跟着改。

## 1. 项目定位

`copy-claude-code`（命令名 `claude-pro`）是 Node.js 写的终端编码 agent（Node 22 以上，ESM）。它可以接多家模型厂商：`/connect` 可以连接 Anthropic、OpenAI、DeepSeek、Kimi、智谱、通义、OpenRouter、7bit.fun 网关或用户自己的接口，每家用自己的 key，可以同时连几家。

- **请求发给哪家**：由模型名决定，写法是 `厂商/模型`；不带前缀的旧写法按 7bit.fun 处理。
- **默认模型**：跟随已连接的厂商（`Config.defaultModelSpec`）。`opus`、`sonnet`、`haiku` 指向已连接的 Claude 厂商（`Config.aliasTarget`）。
- **7bit.fun**：是其中一家，另外提供余额，以及跨电脑会话用的设备中转。
- **凭据**：不读 Claude CLI 的 OAuth，也不读 Codex CLI 的登录文件。
- **权限**：完全放开，工具调用从不询问。安全网是文件检查点、`/rewind` 和 PreToolUse hook。

## 2. 代码分层

```text
bin/claude-pro.js        入口：交互式会话交给监督进程，其余直接进 main
src/
  main.js config.js      参数与模式分流；配置与模型解析（INSTALL_DIR 按它的位置算，所以留在顶层）
  supervisor.js          监督进程（只用 Node 内置模块）
  restart.js selfcheck.js updater.js   重启交接、启动自检、/update
  core/                  Agent 与会话，不依赖终端界面
  providers/             模型厂商：请求、协议转换、网关、限流、价格
  remote/                本机会话之间、跨电脑、网页实时视图的数据
  tools/                 模型可调用的工具
  ui/                    终端界面：App（repl.js 及 app-*.js）、屏幕、输入框、对话框、斜杠命令、-p 输出
  web/                   本机网页控制台：服务端、API、后台会话宿主；web/js/ 是页面的原生 ES 模块
  browser/ utils/        Browser 工具的 DevTools 连接；通用函数
```

依赖方向：`ui`、`web` → `core`、`providers`、`remote`、`tools` → `utils`、`config.js`。

已知的例外：

- `core` 不引用 App、Screen、Editor，只从 `ui/ansi.js` 引用纯字符串函数 `stripAnsi`。
- `remote/remote.js` 引用 `ui/render.js`：它要按页面宽度把工具调用排成和终端一样的行，属于视图模型。
- `web/api.js` 从 `ui/commands.js` 取模型和 effort 的选项，和 `/model`、`/effort` 共用一份。

正在运行的监督进程按路径使用 `bin/claude-pro.js`、`src/main.js` 和 `src/supervisor.js`，这三个文件不能挪。

```mermaid
flowchart TB
    BIN[bin/claude-pro.js] --> SUP[supervisor.js]
    BIN --> MAIN[main.js]
    SUP -. 子进程 .-> MAIN
    MAIN --> REPL[ui/repl.js App]
    MAIN --> PRINT[ui/print.js -p]
    MAIN --> WEB[web/server.js 控制台]
    WEB --> HOST[web/host.js SessionHost] --> REPL
    REPL --> CTRL[core/session-control.js]
    REPL --> RT[core/runtime.js]
    PRINT --> RT
    RT --> AGENT[core/agent.js]
    RT --> TOOLS[tools/*]
    RT --> MCP[core/mcp.js]
    RT --> HOOKS[core/hooks.js]
    AGENT --> API[providers/api.js]
    API --> CHAT[providers/openai-chat.js]
    API --> GW[providers/gateway.js]
```

## 3. 进程

| 进程 | 是什么 | 状态文件（都在 `CONFIG_DIR`，默认 `~/.claude-pro`） |
|---|---|---|
| 监督进程 | 交互式会话的父进程；子进程以退出码 75 结束就再启动一次 | `CLAUDE_PRO_RESTART_FILE` 指向的交接文件 |
| 会话进程 | 一个终端会话（`ui/repl.js` 的 App） | `peers/<id>.json`、`projects/<项目>/<会话>.jsonl` |
| 网页控制台 | `claude-pro web`，以 detached 方式运行；后台会话都跑在它里面 | `web.json`、`web-running.json`、`web-handoff.json`、`web-errors.log` |
| PTY 宿主 | 控制台右侧面板的终端（`web/pty-host.js`）；控制台重启时它不断 | `web-pty.json` |
| 浏览器中转 | 替所有会话保持到用户浏览器的 DevTools 连接（`browser/broker.js`） | `browser-broker.json` |
| REPL 解释器 | REPL 工具的 Python/Node 进程，每个会话（`config.owner`）各一个 | — |

多个进程会在任意时刻读彼此的状态文件，所以写状态文件都用 `utils/jsonfile.js`：先写临时文件，再改名覆盖。这样读的人看到的要么是旧文件、要么是新文件，不会是写了一半的文件；写失败时临时文件会被删掉。只有三处例外：

- settings 文件：改名失败时退回原地写；
- 会话文件压实：要 fsync；
- `pty-host.js`：不引用 claude-pro 的任何代码。

### 3.1 监督进程与自重启

交互式会话（TTY、非 `-p`、非 `config`）由 `bin/claude-pro.js` 交给 `supervisor.js`。

- **启动子进程**：监督进程用 `stdio: 'inherit'` 把真正的程序作为子进程跑在同一个终端上，环境变量是 `CLAUDE_PRO_SUPERVISED=1` 和 `CLAUDE_PRO_RESTART_FILE`。
- **退出码**：75 就再启动一次，并带上 `CLAUDE_PRO_RESTARTED=1`；其他退出码原样传出去。
- **不 import 项目代码**：源码改坏了也拖不垮监督进程。它自己和 bin 改了，要等下次真正启动才生效。

重启流程（`restart.js`、`ui/app-restart.js`）：

1. **触发**：有三种来源：
   - 模型调用 `Restart` 工具；
   - 用户输入 `/restart`；
   - 源码监视发现 `src/`、`bin/` 的内容真的变了。启动时记下每个文件的摘要，只比较内容。本会话回合中的改动，回合结束时加载；空闲时看到的改动是别处做的，等源码一段时间不再变化后才加载。
2. **自检**：`runSelfCheck()` 起一个临时进程跑 `--self-check`（第 12 节）。不通过就不重启，把错误告诉模型或用户。
3. **推迟**：工具触发的重启推迟到回合结束，因为那条 tool_result 和模型的收尾回复要先写进会话。按 Esc 打断回合时，重启也取消。
4. **交接**：`restartNow()` 把状态写进交接文件，以 75 退出。状态包括会话、模型和 effort、待办、草稿和光标、排队的消息、检查点、给模型的提示。终端原样交给下一个进程。
5. **新进程接手**：`main()` 读出交接文件后删掉它，接着用里面的会话。不画欢迎框，只打印一行 `↻ Restarted`，然后把"已重启"提示和排队的消息合成一个回合发出去。

几点补充：

- `Restart` 工具只给能重启的会话：子 agent 永远没有，npm 装的副本也没有。
- `childEnv()` 会删掉上面三个环境变量，免得 Bash 启动的子进程误以为自己是可重启的会话。
- `/cd <目录>` 也走重启：对话、模型、待办、排队的消息照常带过去；项目设置、CLAUDE.md、记忆、系统提示词按新目录重新加载。`/cd` 不计入"5 分钟 5 次"的循环保护。

### 3.2 网页控制台与后台会话

`web/server.js` 是控制台的 HTTP 服务，要登录；远程访问经隧道进来。后台会话不是独立的进程，而是控制台进程里的 App：由 `web/host.js` 的 `SessionHost` 管理，每个会话有一个什么都不画的假终端（`HeadlessScreen`）。

- **按 owner 隔离**：每个会话的后台 shell、REPL 解释器、浏览器标签页按 `config.owner` 分开。
- **加载新代码**：只能靠新进程。控制台等所有会话都空闲后先自检，再把每个会话的交接状态写进 `web-handoff.json`，然后整个进程重启。新控制台用同样的会话 id 把它们接起来，打开的页面照常使用。
- **崩溃恢复**：`web-running.json` 记着正在运行的会话。控制台没留交接就消失了（崩溃、被杀），下次启动时按这份名单把会话带回来。
- **空闲回收**：30 分钟没人用、也没人看的会话会被收起，以退出码 0 结束；再打开时约十分之一秒就能恢复。
- **一个事件循环**：所有会话和页面共用它，任何同步阻塞都会把它们一起卡住。所以：
  - 会话在控制台里结束时，后台 shell、解释器、MCP 服务器不用同步方式结束（`closeRuntime` 的 `sync`）。两种情况例外，照旧同步结束，因为进程接着就要退出，异步的 kill 来不及做完：监督下的会话，以及控制台整体重启（`host.restarting`）。
  - 异步结束后台 shell 时，先删掉它的登记文件，免得这期间别的会话把正在被杀的 shell 接管过去。
  - KillShell 和孤儿 shell 清理里的 `ps -W`、`taskkill` 是异步的（`core/shells.js` 的 `msysRowsAsync`）。
  - 子 agent 在另一个目录时，git 快照异步取。
  - 控制台每分钟查看一次事件循环被卡了多久，超过 1 秒就写进 `web-errors.log`（`SessionHost.checkLag`）。
- **没人捕获的异常**：控制台进程不退出，因为退出会结束所有会话。它记日志，并在每个会话里提示一次；同一条消息每小时最多提示一次（`SessionHost.unexpected`）。

### 3.3 网页实时视图

「运行中」会话页实时显示一个会话，也能在页面上操作它。会话不为它单独开端口：本机的 `PeerNode`（`remote/peers.js`，127.0.0.1 上带 token 的小 HTTP 服务）提供两个接口，由控制台进程代为转发：

- `GET /events`：SSE 事件流，来自 `remote/live.js` 的 `LiveFeed`，有人在看时才保留条目；
- `POST /command`：页面指令。

**事件模型**

- 页面看到的是一串条目（`user`、`text`、`thinking`、`tool`、`output`、`summary`、`image`），由事件 `user/start/delta/stop/tool/progress/sub/done/output/image` 更新。
- 归约函数 `applyEvent`、`hydrate` 只有一份，在 `web/js/transcript-model.js`。它不 import 任何模块：页面直接加载它，`remote/remote.js` 把它转出给 Node 端使用。
- 页面连上、`/clear`、`/resume`、`/rewind` 之后，`transcriptItems` 按 `agent.messages` 重建条目。

**终端打印怎么到页面**

- 每次 `Screen.log` 都经 `screen.onLog` 转成一个 `output` 事件。
- 已经有专门事件的打印改走 `App.logLocal()`：用户消息回显、流式 Markdown、思考、工具头和结果、欢迎框、恢复会话时重印的历史。`logLocal` 在打印期间把 `remoteMuted` 加一，页面就不会看到两遍。
- **约定**：新增会改变对话显示的地方时，要么发事件，要么重建条目，同时把对应的终端打印改成 `logLocal`。

**页面指令**（`App.pageCommand`，`ui/app-remote.js`）

- `send`：等同在输入框敲回车。忙时排队；`/命令`、`!`、`#`、`@会话` 都照常处理；可以带图片（最多 6 张，每张不超过 5 MB）。
- `interrupt`：等同按 Esc。
- 对话框：按选项下标回答。
- 只读查询：`options`、`suggest`、`list`、`output`。忙时也回答，不在终端里显示任何东西。
- `/exit`、`/quit`、`/restart`、`/reload`、`/update`：一律拒绝。这是用户定的规则（2026-10-26）：结束会话、重启和更新只在终端里做。

**右侧面板**（`web/js/dock*.js`）

布局照 VS Code，每个工作区有自己的工作台：

- 文件树和 CodeMirror 6 编辑器：后端是 `web/files.js`。读写保留原编码和换行，删除只移进回收站。
- 源代码管理：后端是 `web/git.js`。每个操作是一条不经 shell 的 git 命令；查询带 `GIT_OPTIONAL_LOCKS=0`，不抢 agent 的索引锁。
- xterm.js 终端：后端是 `web/pty.js` → `web/pty-host.js`。
- 浏览器（编辑区的一个标签，`web/js/dock-browser.js`）：实时显示 claude-pro 自己的浏览器，后端是 `web/browser-view.js`。
  - 画面是页面自己的帧（`Page.startScreencast`），画在 canvas 上：网页脚本不在控制台页面里运行（iframe、webview 会给网页一条通向控制台的路，Cursor 的 EMBRACE 漏洞就是这样）。
  - 一次显示一个页面：agent 最近选中的标签页（`browser/panel.js` 的 `announceOwnTab`）、刚打开的标签页，或用户在面板里选的。用户正在面板里操作时（`userActive`），画面不跟着 agent 跳走。只在有面板显示时出帧，按最大的那个面板的尺寸，帧间隔至少 `frameMs`；跟不上的面板（远程访问）只拿最新的一帧，不排队。
  - 输入（鼠标、滚轮、按键、粘贴、输入法提交的文字）是按顺序批量 POST 的 DevTools 输入事件。点击、按键之后，控制台在页面里查一次光标位置（`CARET`），面板把隐藏文本框挪到那里：输入法的候选窗跟着出现在输入框旁边，合成中的拼音显示在这个文本框里。页面弹出 alert/confirm 时，输入请求立刻返回（`pageInput`），不等对话框关掉。
  - 复制：远程访问时，Ctrl+C/X 或菜单"复制选中的文字"把页面里选中的文字（密码框除外）写到用户这台设备的剪贴板；在本机打开控制台时，页面自己的复制已经进了系统剪贴板，不再重复写。
  - 用户和 agent 共用这个浏览器（`browser/panel.js`，同一进程里的共享状态）：
    - 「我来操作」把浏览器从 agent 手里拿过来，agent 的 Browser 调用在 `waitForPanel` 里等，直到用户交还（最多 `maxWaitMs`，超时返回错误让模型去问用户）；没拿过来时，用户最近 `graceMs` 内在面板里操作过，agent 也先等一等，不在用户输密码时去点别处。等的时候转录里显示进度。
    - 用户在面板里做的事记在 `logPanel`：点了什么（按页面里的元素描述）、在哪个输入框打了几个字（不记内容）、去了哪个网址、切换和关闭标签页、怎么回答对话框。agent 下一次用浏览器时，这些作为一条说明放在工具结果最前面（`panelNote`，每个会话从它连上浏览器之后算起）。
  - 控制台进程设 `ownBrowserOptions.panel`：它的会话在调用不指定浏览器时用 claude-pro 自己的浏览器；控制台启动的这个浏览器窗口放在屏幕外（实测：屏幕外的窗口照常按屏幕刷新率出帧，最小化的不出），面板菜单可以把它挪到桌面上。
  - agent 开始在这个浏览器里工作时（会话状态里的 `browser`），实时页面自动打开面板显示它，每个会话一次。
  - 选取元素：面板发 `hover`、`pick` 两种输入（不传给页面）。`FIND_AT` 在页面里找点到的元素（进同源 iframe；小的按钮、链接里点到的子元素算作那个按钮），`pickAt` 用它的 backendNodeId 作 ref（就是 Browser 工具快照里的 `e…`，各个连接通用）、按 `session.js` 同样的规则算标签页 ID。面板把描述作为引用加进实时页面的输入框（`dock.js` 的 `setDockQuote`）。agent 还没选标签页时，Browser 工具就用面板正在显示的那个（`panelShownTab`），引用里的 ref 直接能用。
  - 本机的网页：对话里指向本机地址的链接（`markdown.js` 的 `localLinks`，工具输出里被颜色码断开的地址先接上）由 `dock.js` 拦下，用 `open` 动作在面板里打开（同一地址的标签页重新加载，浏览器没启动就先启动，`connect({keep})` 在没有面板连上时也连着）。地址栏列出本机的网页服务（`localServers`：netstat/lsof 找监听本机或全部地址的端口，逐个 GET /，留下回 HTTP 的；排除控制台自己、终端宿主、浏览器调试端口、Node inspector，非常见服务程序只留有页面标题的）。
  - 文件：面板连着时，浏览器的下载由控制台接管（`Browser.setDownloadBehavior` 的 allowAndName 到暂存目录，完成后按网站给的文件名移到"下载"文件夹，重名加序号），列在状态里，`/api/browser/download/<id>` 给设备取，agent 从 `panelNote` 得知存放位置。实测：设下载方式的那个连接断开后浏览器恢复默认，所以面板关掉后的下载由浏览器自己存。页面的文件选择框被拦下（`Page.setInterceptFileChooserDialog`，否则会在屏幕外弹一个看不见的窗口），面板请用户从设备选文件，文件经 `/api/browser/upload` 流式传到 `browser-uploads/`（保留一天），再用 `DOM.setFileInputFiles` 交给页面；拖到面板上的文件用 `Input.dispatchDragEvent` 放进页面。上传是唯一不发 JSON 的请求，要带 `x-claude-pro-upload` 头（跨站页面不能不经预检发这个头）。
- CodeMirror 和 xterm.js 由 `scripts/build-vendor.mjs` 打包到 `web/vendor/`，不要手改。

### 3.4 会话之间的消息与配对的电脑

- **本机**：会话之间经 `remote/peers.js` 直接互发、直接执行。
- **其他电脑**：两台电脑配对后才能互发，经网关的设备中转，不需要账号。
  - 设备身份（`remote/devices.js`）：一把 Ed25519 密钥用来签名，一把 X25519 密钥用来算共享密钥。
  - 配对（`remote/pairing.js`）：配对码 9 位。前 3 位是在中转上碰头的位置；后 6 位只在两台电脑之间用于 CPace（PAKE），输错的一方什么也看不到。
  - 中转（`remote/relay.js`）：每个请求都用设备密钥签名；消息用 AES-256-GCM 端到端加密，中转只看得到谁和谁、在什么时候、发了多大的消息。
- **执行规则**：取决于对方电脑的 `mode`。`run` 直接执行；`ask` 先在终端和网页上弹窗询问，10 分钟没人回答就按拒绝处理。任务那一轮结束后，最终的回答文本会发回给对方。
- **寻址**：`@名字` 补全、`/peers`、ListPeers 都用 `resolvePeer`，匹配顺序是：本机名字、`电脑/名字`、唯一的名字、唯一的电脑名。

## 4. 一个会话的组成

### 4.1 App 与 SessionControl

`ui/repl.js` 的 `App` 是一个交互会话：负责终端、输入框、流式渲染、斜杠命令，同时实现 Agent 的 io。它按职责分成几个文件，类定义末尾把这些文件的方法并到 `App.prototype` 上：

- `ui/app-peers.js`：会话互发与授权；
- `ui/app-remote.js`：中转连接、网页实时视图、页面指令；
- `ui/app-restart.js`：重启、热加载、更新。

会话的工作状态放在 `core/session-control.js` 的 `SessionControl`（`app.control`）里，和终端无关：

- 正在做什么（`busy`，以及正在启动的回合 `starting`）、怎么停下（`controller`）、状态文字、开始时间、token 数、限流等待；
- 排队的消息（`queue`）和打开的问题（`dialogs`）。

**约定**：所有让会话忙起来的工作都经 `control.run({status}, (signal) => …)`，包括回合、`!` 命令、`/compact`、`/rewind` 的总结、`/doctor`、`/connect` 的检查。

- `run` 无论成功还是失败都会结束这项工作，然后调 `onIdle`，也就是 `App.sendWhatWaited()`。它发出排队的消息和后台 agent 的报告，或者执行等着的重启。
- 命令中间的一步（例如 `/connect` 先查 key、再读模型列表）用 `run({idle: false})`：排队的消息等整个命令结束再发（`onSubmit` 在每个命令结束后调 `sendWhatWaited`），不在两步之间插进一个回合。
- 已经有工作在跑时，`run` 拒绝第二个。
- 回合内容还在准备（读附件）时，先用 `control.claim()` 占住会话，这期间发来的第二条消息会排队；别的 `run` 也被拒绝，只有这个回合自己（`run({claimed: true})`）能开始。
- App 上的 `busy`、`controller`、`turnStarting` 是只读的 getter，没法绕过 `run`。

### 4.2 Runtime

`core/runtime.js` 的 `createRuntime()` 按下面的顺序组装一个会话：

1. 配置（`loadConfig`，再叠上记住的 `/model`、`/effort`）和本会话的 `owner`；
2. Trace 和检查点（`CheckpointStore`）；
3. Agent 和 Skill 的定义（`core/agents.js`），以及 MCP 服务器（`core/mcp.js`）；
4. Shell（`utils/shell.js` 的 `findShell`）、hooks（`core/hooks.js`）、后台任务（`core/tasks.js`）；
5. 工具集合（`tools/index.js` 的 `buildTools`）；
6. 系统提示词：第一次用时才构建，之后保持不变（见 6.3）；
7. 主 Agent 和 `spawnSubagent`。子 agent 共用配置、检查点和 hooks，有自己的消息、io 和深度，最多嵌套 2 层（`maxSubagentDepth`）。

它还负责认领会话（`useSession`），并在 15 秒后清理旧数据。

### 4.3 io 接口

Agent、Runtime 和工具通过 `io` 对象和界面打交道。io 有三种实现：

- App；
- `-p` 模式的 `printIo`（`ui/print.js`）；
- 子 agent 的 io，由父 io 的 `subagentIo()` 返回。

每个调用都写成可选的 `io.x?.()`，所以缺了某个方法哪里都不会报错，只会悄悄出问题：几小时的限流暂停没有任何提示，或者对话没有保存。为此：

- `core/io.js` 列出全部方法（`IO_METHODS`），以及每种实现必须有的方法（`IO_REQUIRED`，分 `main`、`interactive`、`subagent` 三种）；
- 自检检查三种实现是否齐全，并检查 `core/agent.js`、`core/runtime.js`、`core/tasks.js`、`tools/*` 调用的每个 io 方法都在清单里。

新增 io 调用时，先把它写进清单，再加到需要它的实现里。

## 5. 配置

`config.js` 合并四层设置，后面的覆盖前面的：

1. 内置默认值；
2. `~/.claude-pro/settings.json`；
3. 项目的 `.claude-pro/settings.json`；
4. 项目的 `.claude-pro/settings.local.json`。

**普通设置**（写在顶层，`BASIC_SETTINGS`）有六个：

| 设置 | 说明 |
|---|---|
| `model`、`effort` | `/model`、`/effort` 会记住选择，`--model`、`--effort` 只覆盖本次启动 |
| `decisionModel` | Plan、architect、reviewer 子 agent 用的模型 |
| `promptCacheTtl`、`subagentPromptCacheTtl` | 主对话和其他请求的缓存时长 |
| `cleanupPeriodDays` | 只从用户自己的 settings 读 |

旧的 `env` 写法（`CLAUDE_PRO_GATEWAY_MODEL`、`CLAUDE_CODE_EFFORT_LEVEL`，以及两个缓存时长的旧名）还能读，但只读不写。

**高级设置**（`env` 块，`KNOWN_KEYS`）只开放 `CLAUDE_PRO_MACHINE_NAME` 和 `CLAUDE_PRO_PYTHON`。

**只读、不列出的变量**（`ENV_ONLY_KEYS`）：照常从进程环境和 `env` 块读取，但不出现在设置里。包括：网关地址、上线开关、输出上限、thinking 预算、超时、Git Bash 和 rg 的路径、关闭缓存、重试次数、最长限流等待、话题标题、记忆、Trace、浏览器。测试和自检靠这些变量指向假网关、不上线。

**key 的来源**：网关 key 只来自 `/connect` 保存的 `gateway.json`，没有对应的环境变量，也不读 `.env`。其他厂商的 key 存在 `providers.json`。

**项目信任**：项目里的 hooks、mcpServers、env 和 `.mcp.json` 会在本机运行程序或改配置，要用户信任这个项目之后才生效。

- `trusted-projects.json` 记录每个项目这些内容的哈希，内容一变就重新询问。
- 询问的时机：终端会话启动前问 y/n；网页新建会话前弹窗；会话里用 `/trust`。
- 家目录下的这类文件算用户自己的；设了 `CLAUDE_PRO_TRUST_PROJECT=1` 就不问、直接信任。

## 6. 模型请求（providers/）

### 6.1 路由与协议

`providers/api.js` 只对上层暴露 `streamMessage()` 和 `quickQuery()`，Agent 不知道请求最后发给了哪家。

- **按厂商建 client**：`getClient(config, model)` 为模型所属的厂商（`model.provider`）各建一个 SDK client。
- **Anthropic 协议的厂商**：直接收 Messages 请求。key 放在连接时测出来的请求头里（`x-api-key` 或 `Authorization: Bearer`）。
- **OpenAI 协议的厂商**：SDK 的自定义 `fetch`（`providers/openai-chat.js` 的 `chatFetch`）把请求转成 `/chat/completions`，再把流式回复转回 Anthropic 事件。厂商因为某个参数拒绝时，记下来，去掉它重发一次。
- **网关**（`providers/gateway.js`）：负责登录和模型列表，列表里的 `max_input_tokens` 用作压缩阈值。只有发给网关的请求带 `X-Claude-Code-Session-Id`。
- **思考块不跨厂商**：每个 thinking 块记下来源（`origin`），只发回给产生它的那家。输出上限、缓存被拒等情况按"厂商 + 模型"分别记住。
- **图片**（`utils/images.js` 的 `fitImage`）：每次请求都带着整个对话，所以请求体有多大取决于图片的字节数（网关和 API 都限 32 MB）。长边超过 1568 px 的图片先缩小；PNG 太大时另存一份 JPEG，JPEG 更小就用 JPEG。所有进入对话的图片都先经过这一步，对话里原有的大 PNG 由 `Agent.lightenImages()` 补做。

### 6.2 错误、重试与限流

`streamMessage()` 把 SSE 组装成完整的回复（文本、thinking、tool input、usage、stop reason），并经 `onEvent` 推给界面。各种错误这样处理：

| 情况 | 处理 |
|---|---|
| 408、409、429、5xx | 指数退避重试 |
| `max_tokens` 超过上限 | 记下服务端的上限，立即重试 |
| 模型不支持 effort | 去掉 `output_config` 重试，并记住这个模型 |
| prompt too long | 交给 Agent 压缩 |
| `cache_control` 被拒 | 在被点名的位置去掉标记重发；请求成功后才记住 |

`CLAUDE_PRO_MAX_RETRIES=0` 关掉所有重试，包括限流等待。

限流决策在 `providers/ratelimit.js`，依据的是这几个响应头：

| 响应头 | 含义 |
|---|---|
| `anthropic-ratelimit-unified-reset` | 窗口的重置时间（秒级 epoch） |
| `anthropic-ratelimit-unified-representative-claim` | 哪个窗口用完了：`five_hour`、`seven_day`… |
| `anthropic-ratelimit-unified-overage-status` | 额外用量能否接上；只有它也是 `rejected` 或缺失时，重置时间才算等待时间 |
| `retry-after` | 普通的限流提示 |

决策规则：

- 30 秒以后才重置（5 小时或每周窗口用完）：暂停到重置时间，加一点余量和抖动，再原样重发；
- 30 秒以内：按普通重试处理；
- 没有任何时间信息：退避重试，间隔最长 5 分钟。

总等待时间不超过 `CLAUDE_PRO_RATE_LIMIT_MAX_WAIT_MS`（默认 6 小时）。

暂停期间：

- 用墙上时钟分段睡眠，电脑从睡眠中醒来就能马上发现已经过了重置时间；
- 按 Esc 可以取消，自动压缩时也一样；
- 可以用 `/model` 换个模型马上继续。

限流暂停要让用户看到，有三点：

- **三个来源都要接**：主 agent 的回合（`streamEvent`）、主 agent 的压缩（`compactProgress`）、子 agent（`subagentIo()` 返回的 io）。这一点由 io 清单和自检保证（4.3）。
- **何时再提示**：由 `shouldAnnounce(prev, ev)` 决定：第一次提示，之后只在重置时间移动超过 2 分钟时再提示。
- **旁路请求不等**：`quickQuery()` 默认遇到限流直接报告，因为旁路请求没有地方显示"正在暂停"。

### 6.3 提示词缓存

代码分在三处：

- `core/cache.js`：缓存时长规则、标记的构造、命中统计；
- `buildParams()`、`streamMessage()`：打标记，以及被拒时的降级；
- `core/agent.js`：用量记录和压缩。

要点如下：

- **断点**：最后一个工具、系统提示词、最新一条消息的最后一个块。`quickQuery()` 不给消息打标记。
- **缓存时长分两类**：`main` 是主 agent 的回合，默认 1 小时；`other` 是子 agent、压缩和旁路请求，默认 5 分钟。端点不认 `ttl` 时退回 5 分钟。
- **系统提示词在会话中途不变**：`runtime.systemPrompt()` 构建一次后就保持不变。
  - 保存记忆、`/config set` 只把它标为"过时"；到 `/clear`、压缩、`/model` 时才重建。
  - 日期和 git 状态是一份快照，主 agent 和子 agent 共用。
  - 跨过午夜也不重建，而是用 `addReminder()` 在下一条用户消息末尾提醒新日期。
  - 恢复的会话沿用当时的系统提示词（保存在会话文件里）；只有模型或提示词代码版本（`PROMPT_CODE_VERSION`）变了才重建。
- **压缩复用对话自己的缓存**：摘要请求就是对话本身的请求，摘要指令放在最后一条用户消息的末尾。
  - 不要给它加 `tool_choice`、改 effort，或改 `max_tokens` 与 thinking 的关系：这些都会改变缓存键。
  - 确定缓存已经过期时（`Agent.cacheExpired()`），不给消息打标记，按普通输入计费，比写缓存便宜。
- **统计**：`CacheStats`（`agent.cache`）记录命中率、未命中的可能原因，以及缓存是否还热。缓存还热时，`/model`、`/effort` 会先确认。
- **空闲后清理**：距上次活动超过 65 分钟，缓存已经过期，这时 `clearOldToolResults()` 把可清理的旧工具结果换成占位符（全文另存到磁盘），并去掉所有 thinking 块。例外：上一轮停在没完成的工具调用、又用的是手动思考（`MAX_THINKING_TOKENS`）时不清理。
- **改请求前缀要谨慎**：系统提示词、工具描述、`output_config`、`thinking` 都属于请求前缀。改之前想清楚它会不会在会话中途变化：变一次，整段历史的缓存就要重写一次。

## 7. Agent 循环（core/agent.js）

```mermaid
flowchart TD
    A[用户消息] --> B[UserPromptSubmit hooks]
    B --> C[本轮检查点]
    C --> D[规范化消息与自动压缩检查]
    D --> E[streamMessage]
    E --> F{有 tool_use?}
    F -- 否 --> G{需要继续?}
    G -- 是 --> E
    G -- 否 --> H[Stop hooks + 返回文本]
    F -- 是 --> I[校验输入 + PreToolUse hooks]
    I --> K{连续的只读工具?}
    K -- 是 --> L[并行执行]
    K -- 否 --> M[按顺序执行]
    L --> N[PostToolUse + 结果截断/落盘]
    M --> N
    N --> O[tool_result 写回]
    O --> D
```

- **执行顺序**：连续的只读工具并行执行，有副作用的工具按顺序执行。每个调用都要经过输入校验和 hooks。
- **检查点**：`Write`、`Edit`、`MultiEdit`、`NotebookEdit` 执行前会记录检查点；Bash 造成的文件变化不在检查点里。
- **超大结果**：存到 `tool-results/`，只把预览和路径发回给模型。
- **自动压缩**：上下文用到上游输入上限的 100%（`Config.compactWindow()`）时触发。
  - 压缩用的提示词、替代对话的那条消息在 `core/compaction.js`。
  - 用户自己的消息不进摘要，而是逐字保留在摘要后面：最新的约 2 万 token 原样保留（`keptUserMessages()`）。
  - 连续失败 3 次后，本对话不再自动压缩，直到 `/compact` 成功或执行 `/clear`。
- **自动续写**：回复撞上输出上限，或者模型没回复就结束了回合，都会请模型继续。

## 8. 工具与扩展点

`tools/index.js` 汇总主 agent 的工具。`toolsForSubagent()` 按 agent 定义过滤，子 agent 永远拿不到 TaskOutput、TaskStop、TodoWrite、AskUserQuestion、Restart、Effort、ListPeers、MessagePeer。

| 类别 | 工具 | 要点 |
|---|---|---|
| 文件 | Read、Write、Edit、MultiEdit、NotebookEdit | 保留 CRLF/BOM 和编码；Edit 的 old_string 在文件里唯一就能改；Write 前要先完整读过；MultiEdit 要么全改要么全不改 |
| 搜索 | Glob、Grep | 优先用 ripgrep（PATH 上没有就找 VS Code 自带的），都没有就用 JS 扫描 |
| Shell | Bash、BashOutput、KillShell | 后台命令见 `core/shells.js`：输出写到磁盘；重启后由下一个进程按对话 id 接管；10 分钟没人接管就清理 |
| 代码 | REPL、Processes | 常驻的 Python/Node 解释器；列出和结束进程 |
| Web | WebFetch、WebSearch | 见下 |
| 浏览器 | Browser | 见下 |
| Agent | Task、TaskOutput、TaskStop | 前台和后台子 agent |
| 交互 | TodoWrite、AskUserQuestion、Effort | |
| 会话 | ListPeers、MessagePeer、Restart | 只在能用的会话里提供 |
| 扩展 | Skill、MCP 工具 | MCP 工具名是 `mcp__<server>__<tool>` |

- **WebFetch**：先发普通请求，带 Cookie jar、手动跟随跳转。拿不到页面时交给无头 Chrome（`browser/render.js`），例如反爬验证页、403/429/503、JS 空壳页。Cloudflare 的托管验证过不去，这时报错，让模型改用 Browser。
- **WebSearch**：用会话的模型加服务端工具 `web_search`。模型请求失败时才自己抓 DuckDuckGo/Bing 的搜索页，并在结果前注明。
- **Browser**：经 DevTools 操作用户自己的 Edge/Chrome，或 claude-pro 自己的浏览器。
  - 连接由 `browser/broker.js` 替所有会话保持，每个浏览器只需点一次"允许"。
  - 标签页 ID 是 `t` 加 targetId 的前缀，重连、重启后不变。
  - 在网页控制台里，调用不指定浏览器时用 claude-pro 自己的浏览器，控制台右侧面板实时显示它，用户可以在里面操作（3.3）。
- **MCP**（`core/mcp.js`）：支持 stdio 和 streamable HTTP 两种 server，配置来自 `.mcp.json` 或 settings 的 `mcpServers`。
- **Hooks**（`core/hooks.js`）：settings 里的 command hooks。事件 JSON 经 stdin 和 `CLAUDE_PRO_HOOK_INPUT` 传入。退出码 0 表示通过，stdout 作为额外上下文；2 表示阻断，stderr 返回给模型；其他非零只警告。
- **Skills 与自定义 Agent**（`core/agents.js`）：从 `.claude/agents`、`.claude/skills`、`.claude-pro/skills` 和用户级目录加载。
- **新增工具**：在 `buildTools()` 里注册，写明 `readOnly`、`editsFiles`、输入 schema 和中断时的行为。
  - 会改文件的工具要接入 `CheckpointStore`。
  - 会启动外部命令的工具要考虑 hooks、超时、输出截断，以及在控制台进程里不能同步阻塞（3.2）。

## 9. 会话与项目状态

```text
~/.claude-pro/                     （CLAUDE_PRO_CONFIG_DIR 可改）
├─ settings.json  gateway.json  providers.json  trusted-projects.json  device.json  paired-devices.json …
├─ peers/  shells/  session-owners/  cache/  trash/
└─ projects/<规范化的项目路径>/
   ├─ <会话 id>.jsonl               meta/message/reset 记录，只追加
   ├─ <会话 id>.history.jsonl.gz    压实时移走的旧内容
   ├─ tool-results/  checkpoints/  traces/  memory/
```

- **项目目录名**：路径里 a-z、A-Z、0-9 以外的字符换成 `-`（和 Claude Code 一样）。路径里有非 ASCII 字符时，再加上路径的哈希（`projectDir`），免得不同的中文目录撞名。
- **会话文件只追加**：reset 记录标出压缩、`/clear` 的位置。
- **压实**：reset 之后 3 秒，以及每小时一次，`compactSession` 把会话文件改写成"合并后的 meta + 最后一次 reset 及其之后的原文"，旧内容 gzip 后追加到 `.history.jsonl.gz`。正被别的进程写的文件不动。
- **认领**：一个会话同一时间只属于一个进程（`claimSession`）。
- **清理**：超过 `cleanupPeriodDays` 天没用的会话，连同它的 trace 一起删掉。
- **检查点**：只覆盖文件工具在修改前记录下的文件。`/rewind` 可以恢复代码、恢复对话，或两者都恢复，也可以从某个位置开始把对话总结掉。

## 10. 权限边界

项目有意让工具直接执行：没有 allow/deny 询问，没有计划模式；旧的权限参数照常解析，但会被忽略。唯一能拦住执行的是 PreToolUse hook。

- Bash、网络访问、文件写入和 MCP 工具默认立即执行。
- 在生产或共享环境里使用时，要靠 hooks、隔离的工作目录和版本控制来保护。
- 网关认证只管模型请求，不限制本地工具。

## 11. 交互式与非交互式

- **交互式终端**：进入 `ui/repl.js`。`/continue`、`--continue`、`--resume` 通过 `core/session.js` 加载当前项目的 JSONL 会话。
- **`-p`/`--print` 或非 TTY**：进入 `ui/print.js`，输出 `text`、`json` 或 `stream-json`。等后台 agent 都报告完才结束；结束时关掉 MCP、浏览器、解释器和后台 shell。
- **`config list/set/unset`**：在 `main.js` 里直接处理，不启动 Agent。

## 12. 验证

没有测试套件（2026-10-20 移除）。`npm run check`（即 `--self-check`，见 `selfcheck.js`，约 1 秒）做三件事：

1. 加载所有入口模块；
2. 在假终端里启动真正的 `App`，用 `CLAUDE_PRO_PEERS=0`、`CLAUDE_PRO_ONLINE=0` 关掉对外的副作用；
3. 检查工具定义、系统提示词和 io 接口（4.3）。

每次重启前也会先跑它。其余验证按改动的风险决定，细则和测试方法见 `CLAUDE.md`。会影响请求格式的改动，要验证这几项：网关请求、SSE tool_use、取消、限流重试、上下文压缩和非交互输出。
