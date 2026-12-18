# Sev（阿七）— 完全访问的命令行编程 Agent

Sev 是一个**自己实现**的终端 AI 编程助手，**支持多家模型厂商**：用 `/connect` 接上 Anthropic、OpenAI、DeepSeek、Kimi、智谱、通义、OpenRouter、7bit.fun 网关或你自己的接口，各用各的 Key，可以同时连接多家、随时切换模型。7bit.fun 只是其中一家，额外提供余额、远程网页控制和跨电脑会话。

最大的特点：**没有任何权限确认**。Bash 命令、文件读写、联网、MCP 工具，模型要用就直接执行，不弹窗、不问、没有 allow/deny 规则。它面向你自己的测试机器，目的是让模型的能力不被打断地发挥出来。作为补偿，每次文件修改都会做检查点，`/rewind` 可以撤销。

```
> 给 math.js 加一个 multiply 函数并补上测试
⏺ Read(math.js)
  ⎿  Read 4 lines

⏺ Edit(math.js)
  ⎿  Updated with 4 additions and 1 removal
⏺ Bash(node test.js)
  ⎿  PASS
```

> **从 claude-pro 升级**：包名改为 `@yanzc/sev`，启动命令改为 `sev`；不要安装同名的 `sev` 包。旧版的 `/update` 不会跨包名升级，请按下方说明重新安装。新用户默认使用 `~/.sev/`；如果只有 `~/.claude-pro/`，就继续在原处读写，登录、会话、记忆和配对无需迁移。项目目录也按同一规则选择 `.sev/` 或 `.claude-pro/`，不合并两套目录。可用 `SEV_CONFIG_DIR` 指定用户配置目录。兼容旧 `CLAUDE_PRO_*` 变量，同一来源优先使用 `SEV_*`。

> **认证**：`/connect` 里粘贴各家的 API Key。7bit.fun 的 Key 保存在 `~/.sev/gateway.json`，其他厂商的保存在 `~/.sev/providers.json`。跨电脑互发任务不需要任何账号：两台电脑用 `/pair` 配对一次即可，用哪家的模型都行。

## 安装与运行

用 [Sev 官网](https://7bit.fun/sev) 提供的脚本一键安装（不需要先装 Node.js）：

```powershell
# Windows（PowerShell）
irm https://7bit.fun/sev/install.ps1 | iex
```

```bash
# macOS / Linux
curl -fsSL https://7bit.fun/sev/install.sh | sh
```

脚本（[install.ps1](install.ps1)、[install.sh](install.sh)）先看机器上有没有 Node.js 22 以上、npm 全局目录能不能写：有就直接用它 `npm i -g`；没有就下载一份便携的 Node.js 24 到 `~/.sev/runtime`（按官方 SHA256 校验），只把 `sev` 这一个命令加进 PATH，不覆盖你自己的 node。连不上 nodejs.org 时（国内）自动改用 npmmirror。Windows 上没装 Git for Windows 时会用 winget 装上（Bash 工具要用 Git Bash）。Windows 上还会在桌面和开始菜单建一个「Sev 控制台」，Linux 桌面上建在应用菜单里：双击运行 `sev web --app`，控制台没启动就先启动，在一个独立窗口里打开。再运行一次就是更新或修复；可以用环境变量 `SEV_MIRROR=npmmirror|official`、`SEV_USE_RUNTIME=1`、`SEV_NO_MODIFY_PATH=1`、`SEV_NO_SHORTCUT=1` 调整，说明在脚本开头。

已经有 Node.js 22+ 的，也可以直接用 npm：

```bash
npm install -g @yanzc/sev
sev                 # 在任意项目目录里运行
```

Windows 上 Bash 工具使用 Git Bash，会自动查找（PATH 里 git 所在的安装目录，或默认安装位置）。

更新是手动触发的：npm 全局安装的版本运行 `/update` 后才检查 npm，并在会话空闲时安装新版；安装由单个会话加锁，完成后通过重启加载新版本并保留对话。源码仓库副本不会被 `/update` 改写。

从源码运行：

```bash
git clone https://github.com/yanzaocheng/copy-claude-code.git
cd copy-claude-code
npm install
node bin/sev.js     # 直接运行
npm link                   # 注册全局命令 sev，之后在任意项目目录里输入 sev
```

> 在 Git Bash 自带的 mintty 窗口里交互模式需要 `winpty sev`；推荐在 Windows Terminal / PowerShell / cmd 中运行。

## 登录与供应商

交互式启动时，如果还没有连接任何厂商，会自动打开 `/connect`；也可以手动运行：

```powershell
sev /connect
sev
sev --model opus
sev -p "用 Read 工具读取 package.json，告诉我项目版本"
```

网关的 key 保存在 `~/.sev/gateway.json`（Windows 对应 `%USERPROFILE%\.sev\gateway.json`），不会读取 Claude CLI 或 Codex CLI 的登录文件。

## 7bit.fun 网关

先登录 https://7bit.fun/user ，在「API 密钥」点「创建新密钥」，然后在 Sev 里运行 `/connect`，选第一项 **7bit.fun**，粘贴 Key。输入时只显示星号和长度；Key 先用 `GET /v1/account` 验证，通过后才保存，并显示账户名和余额。被拒绝时会显示网关的原话，可以再粘贴一次。已经连接时再选 7bit.fun，回车保留原来的 Key，或者粘贴新的替换。`/disconnect 7bit.fun` 忘掉网关 Key，这台电脑的会话随之从网关下线。

2026-11-19 起没有 `/login`、`/logout` 命令，也不再用浏览器跳转授权（网关的 `/cli/login` 已停用）。之前保存的 Key 照常可用，不需要重新连接。

## /connect：选择供应商

和 OpenCode 的 `/connect` 一样：从列表里选一家，粘贴它的 API Key，就能用它的模型。**可以同时连接多家**，它们的模型都列在 `/model` 里，名字一律是 `厂商/模型`（如 `7bit/claude-opus-5-5`、`deepseek/deepseek-v4-pro`、`openrouter/anthropic/claude-sonnet-4.5`），随时切换。没连接的厂商不会出现在 `/model` 里。

- **默认模型跟随已连接的厂商**：设置里没有指定 `model` 时，连了提供 Claude 的厂商（7bit.fun 或 Anthropic）就用 `opus`，否则用第一个连接的厂商在 `/connect` 时选的模型。只连了 DeepSeek 的用户，启动后直接就是 DeepSeek 的模型。
- **`opus`、`sonnet`、`haiku` 是别名**：指向已连接的 Claude 厂商，两家都连了按 `/connect` 列表顺序取 7bit.fun；`7bit/opus` 固定指 7bit.fun 的。
- **兼容旧写法**：不带前缀的名字（`claude-opus-5-5`、`gpt-6.2-sol`）按 7bit.fun 的模型处理，旧设置和记住的选择照常可用。
- **断开时自动换模型**：`/disconnect` 了正在用的厂商，会换到仍连接着的厂商的默认模型。

| 供应商 | 协议 | 地址 |
|---|---|---|
| 7bit.fun | 网关 | 余额、远程网页（`<前缀>.7bit.fun`）靠它 |
| Anthropic (Claude) | Anthropic | api.anthropic.com |
| OpenAI | OpenAI | api.openai.com/v1 |
| DeepSeek | Anthropic | api.deepseek.com/anthropic |
| Kimi (Moonshot) | Anthropic | api.moonshot.cn/anthropic |
| 智谱 GLM | Anthropic | open.bigmodel.cn/api/anthropic |
| MiniMax | Anthropic | api.minimaxi.com/anthropic |
| 通义千问（阿里云百炼） | Anthropic | dashscope.aliyuncs.com/apps/anthropic |
| OpenRouter | OpenAI | openrouter.ai/api/v1 |
| 硅基流动 | OpenAI | api.siliconflow.cn/v1 |
| 火山方舟 | OpenAI | ark.cn-beijing.volces.com/api/v3 |
| Google Gemini | OpenAI | generativelanguage.googleapis.com/v1beta/openai |
| xAI (Grok) | OpenAI | api.x.ai/v1 |
| Ollama（本机） | OpenAI | localhost:11434/v1，不需要 Key |
| 你自己的（Anthropic 兼容 / OpenAI 兼容） | 任选 | 自己填名字和地址：中转站、LM Studio、vLLM…… |

Sev 按模型和**实际连接**选择独立传输：OpenAI 和 7bit 的受支持 GPT 用 Responses；OpenAI 兼容端点用 Chat Completions；Anthropic 及其 Messages 兼容端点用 Messages。三条路径共享会话、工具权限、取消、限流与计费，不再把 Chat 请求转成 Anthropic SDK 请求。仅支持 Chat 的自定义服务不会因为模型名叫 GPT 就收到原生 Responses 专用字段。`/status` 显示协议、上次发送与上游报告的强度、降级信息和加速档位。

连接时的步骤：粘贴 Key（只显示星号）→ 用 Key 请求它的模型列表（自动识别 Key 放在 `x-api-key` 还是 `Authorization: Bearer`；被拒绝可以重新粘贴）→ 从列表里选要用的模型（或“继续用当前模型”）→ 给这个模型发一个很小的请求，确认协议、Key 和模型都对，才保存。模型的上下文窗口、输出上限和价格取自 [models.dev](https://models.dev)（OpenCode 用的模型目录，缓存一天），没有收录的模型按 200k 窗口算、不计价。

Key 保存在 `~/.sev/providers.json`（只有你自己能读）。`/disconnect [供应商]` 忘掉它的 Key；正在用它的模型时会回到默认模型。余额和远程网页只跟 7bit.fun 的登录有关，和当前用哪家的模型无关；跨电脑互发任务靠配对（`/pair`），和任何账号都无关。一段对话中途换到另一家的模型时，上一家的思考过程不会发给下一家（它无法验证别家的签名），换回去时又会带上。

```text
/connect            供应商列表（已连接的打 ✔）
/connect deepseek   直接连接某一家
/model deepseek/deepseek-v4-pro
/disconnect deepseek
```

网关地址是 `https://7bit.fun`。账户余额和用量在网关用户页查看。

## 推理、任务委派与结果验收

```bash
sev --model 7bit/gpt-6.3-astra --effort max --delegate parallel
sev config set delegation auto    # auto、off、parallel
sev config set toolSearch auto    # auto、on、off
```

- `/delegate parallel` 鼓励同时交给不同子 Agent 的独立工作；是否拆分由模型判断。`off` 禁止启动新子 Agent，不中断已启动的任务；`auto` 按需委派。子任务会消耗用量。推理强度由 `/effort` 单独控制。旧 `ultra` 兼容为最高可用固定强度，未指定委派策略时沿用并行偏好。
- `/effort status` 查看本会话、当前模型最近一次主请求的选择值、HTTP 实际发送值及端点公开返回值，也会标出重试和兼容降级。`omitted` 是未发送字段，`none` 是实际档位，`unknown` 是没有可靠回显。它只看本地记录，不发探测请求；回显不等于对网关后端执行方式的证明。
- `/effort persistent` 由用户在当前会话显式选择。OpenAI 官方直连 Astra 6.3 使用托管 `clock` 和 24 小时截止时间，不发送固定 effort；7bit 声明支持时使用 Sev **本地**截止时间和最高可用固定强度，不是官方托管模式。两种模式下，主任务和子任务共享单轮软预算（`persistentBudgetUsd` 默认 10 美元，按估算费用在下一步前暂停，不是账单硬上限）。在网页控制台「设置 → 常用设置」填写 `0`，或运行 `sev config set persistentBudgetUsd 0`，可取消单轮费用限制，仍按用量计费，24 小时时限不变。完成或阻塞就结束，不保证运行满 24 小时。
- `/fast on` 或 `--fast` 只给受支持的 OpenAI 官方直连模型的主请求启用额外收费的加速，不用于持续任务、子任务或摘要。`/fast off` 恢复自动档。用户级 `serviceTier` 默认 `auto`，可设为 `fast`；不支持的连接不会收到该参数，显式 `--fast` 则直接报错。实际档位看 `/status`。控制台在推理菜单中也可单独设置委派和加速。
- `toolSearch` 默认 `auto`，当可用 MCP 工具至少 8 个时按需加载。`on` 另将部分低频工具纳入搜索，`off` 全量列出。支持的 OpenAI 直连使用托管 `tool_search`，其他端点由本地 `ToolSearch` 从当前 Agent 获准的工具中检索，下一步可调用。不会从其他会话获取工具。
- 后台命令结束后通知原任务或空闲用户，不单独唤起模型。需要等待结果时 `BashOutput` 可传 `wait: true`（默认等待 120 秒，最多 600 秒）或指定毫秒数。重复的大段 Read、Grep、Glob 输出只在当前上下文中仍有完全相同原文时才引用；`force: true` 可重取。不会为了节省 token 提前压缩历史。
- `Verify` 记录目标和检查条件，不执行命令。`passed` 要求预先声明并匹配后续独立前台命令的精确结果；`observed` 表示模型记录的观察；未核实、待检查、失败、阻塞分别是 `unverified`、`pending`、`failed`、`blocked`。`/status` 和非交互 JSON 可查看状态。只做提醒，不会为验证重复执行发布、部署或安装。

## 游戏和网站的视觉验收

开发完整游戏或网站时，Sev 会按任务给出美术、分工和可玩性/交互验收建议。小改动、快速原型或预算快用完时优先验证关键状态，不固定截图次数，也不强制启动子任务。`Task` 可选 `assignment` 指定玩法、场景、角色、界面或服务模块和独立文件；同一任务的并行分工不能重复认领同一路径。这是调度检查，并非文件沙箱。Astra 主任务为 `max` 或旧 `ultra` 时，支持 `xhigh` 的这类专业子任务默认用 `xhigh`；显式子任务档位优先。

- `VisualCheck` 打开工作目录内的 HTML 或本机回环 HTTP(S) 页面，默认检查桌面 1366×900 和触屏 390×844。需要本机安装 Chrome、Edge 或 Chromium。每个视口使用独立的临时浏览上下文，不接管用户标签页；页面资源限制在工作目录或本地同源，外部 CDN 和跨端口后端需本地化或同源代理。`SEV_BROWSER=off` 时不提供此工具。
- 默认不点击；模型可传入安全的点击、触摸、按键、短等待和可见性/文本断言，每个视口各跑一遍。工具返回截图、溢出、可见坏图、运行异常和断言结果。**截图会进入对话并传给当前模型**，请使用不含隐私数据的本地测试页面。隔离浏览器不等于隔离后端，勿对有真实副作用的操作做重复测试。
- 文件工具修改界面源码后会提示重新检查。`/status` 和非交互 JSON 的 `visualCheck` 显示本任务的视口、交互和证据缺口，不把截图数量当成视觉合格，也不会为了补证据擅自重放操作。手动或通过 shell 修改的文件不一定能自动追踪。
- `ImageGen` 是 Sev 内置的单张 PNG 工具，使用当前已连接的 7bit.fun 或 OpenAI 官方 Images API，不向任意代理转发，也不向主对话无条件开放服务端付费生图。默认 `imageGeneration=ask`，逐张显示提示词、目标文件、服务和估算费用，**确认后才发送**。费用按服务商实际用量结算，预估不是硬上限。子 Agent、无人值守或未确认时不会代扣；超时不自动重试。不覆盖已有文件。用 `/config set imageGeneration off` 关闭内置工具，`/config set imageGeneration ask` 恢复。

## 音视频（OpenAI 官方直连 Astra 6.3）

```bash
sev -p --model openai/gpt-6.3-astra --audio clip.wav "概括这段录音"
sev -p --model openai/gpt-6.3-astra --video demo.mp4 "找出画面变化的大致时间"
sev -p --model openai/gpt-6.3-astra --video-id file-abc123 "逐段检查已上传的视频"
```

一次一个附件，使用新的 `-p` 请求和固定推理模式，不执行本地工具、不自动重发。`--audio` 发送内联音频；`--video` 在本机抽取最多 12 帧及第一条音轨发送给模型，可能漏掉帧间事件。两者需要 FFmpeg 和 ffprobe，最长 20 分钟，本地视频最大 256 MiB。`--audio-id`、`--video-id` 引用你已上传到 OpenAI 的文件，后者使用托管 `video_read`；Sev 不会调用 Files API 上传文件。媒体附件本身不会写进对话历史，提示词和回答仍会保存。

## 配置

各家的 key 只来自 `/connect`（7bit.fun 的在 `~/.sev/gateway.json`，其他厂商的在 `~/.sev/providers.json`），没有环境变量或 `.env` 文件可以设置它们。

一般只需要 `/connect`、`/model`、`/effort` 和 settings。普通设置直接写在 `settings.json` 顶层（下面也是默认值；`model` 不写时跟随已连接的厂商，见上面的 `/connect`）：

```json
{
  "model": "opus",
  "effort": "auto",
  "decisionModel": "",
  "imageGeneration": "ask",
  "promptCacheTtl": "1h",
  "subagentPromptCacheTtl": "5m",
  "cleanupPeriodDays": 30
}
```

`cleanupPeriodDays` 和 Claude Code 的同名设置一样：会话最后一次使用超过这么多天就删除（连同它的 trace，此后 `/resume` 里也看不到），每次启动后在后台清理所有项目，一台机器一小时最多一次；保存的大块工具输出最多留 7 天、`/rewind` 快照最多 14 天，项目记忆从不删。最小 1，想长期保留就设 `3650` 之类的大数。这一项只从 `~/.sev/settings.json` 读，项目里的设置文件改不了它。

也可以用命令修改：

```bash
sev config list                       # 普通设置，含默认值
sev config set model sonnet
sev config set promptCacheTtl 1h
sev config list --advanced            # 另外显示高级配置
sev config set SEV_MACHINE_NAME 公司
```

会话中 `/config` 默认显示普通设置，`/config advanced` 查看高级项；`/config set model sonnet` 等同于 CLI 的 `config set`。普通设置写顶层，高级设置写 `env`。`/config set/unset` 保留 `--project`、`--local`，分别修改项目共享设置或本地设置。`/model`、`/effort` 仍会记住选择；`--model`、`--effort` 可覆盖本次启动。

设置文件从低到高：`~/.sev/settings.json`、项目 `.sev/settings.json`、`.sev/settings.local.json`。高级项仍兼容进程环境变量（高于设置文件）；普通设置不从进程环境读取。旧 `settings.json.env` 中的 `CLAUDE_PRO_GATEWAY_MODEL`、`CLAUDE_CODE_EFFORT_LEVEL`、`CLAUDE_CODE_PROMPT_CACHE_TTL`、`CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` 只作为兼容别名读取，同文件顶层新字段优先；用 `config set` 或 `/config set` 设置旧别名，会改写顶层新字段并移除同文件旧别名。没有 `--provider` 或 `SEV_PROVIDER` 配置：用哪家由模型名决定（`/model`、`--model deepseek/deepseek-v4-pro`、设置 `model`）。

## 系统提示词

默认使用内置的系统提示词。只想改这一次启动时，用启动参数（和官方 Claude Code 一样）：`--append-system-prompt "..."` 在默认提示词后面追加，`--system-prompt "..."` 或 `--system-prompt-file 文件` 整个替换（工具说明也会一起换掉）。长期的规则写进 CLAUDE.md 或记忆（消息以 `#` 开头）。

## 提示词缓存：自动的，尽量少花钱

每次请求都要把整个对话发给模型，用 Anthropic 的提示词缓存，重复的历史按缓存价（十分之一）计费，不用配置：

- 网关对话默认用 1 小时缓存（停顿一会儿回来不用整段重写）；子 agent、压缩等默认用 5 分钟。顶层 `promptCacheTtl`、`subagentPromptCacheTtl` 修改时长。旧的强制 5 分钟、启用 1 小时和按模型关闭缓存的变量不再生效。
- `/cost` 显示缓存还能保留多久、命中率和没命中的原因；缓存过期后发下一条消息会把整个对话重新写入缓存。
- 缓存还热时 `/model`、`/effort` 会先确认（切换会让缓存失效）；离开一个多小时回来时，清掉较早的工具结果，少重写一些。

## 运行时 Trace：用真实数据优化模型和工具

默认在每个会话写入独立的隐私保护 JSONL：`~/.sev/projects/<项目>/traces/<session-id>.jsonl`。Trace 只保存 turn/request/tool/compaction 的计数、耗时、token 数、缓存 fingerprint 和参数结构，不保存 API key、cookie、token、密码、完整 prompt、工具输入或工具输出。大输出只记录大小和是否落盘；单个文件固定 20 MiB，超出后轮换为 `.1`；30 天没再写入的 trace 在启动时清理。

```text
/trace       # 当前会话的请求、工具、缓存和压缩汇总
/trace 20    # 另外显示最近 20 条结构化事件
```

环境变量 `SEV_TRACE=0` 可以关闭。目录固定为上述项目 Trace 目录，旧 `CLAUDE_PRO_TRACE_DIR`、`CLAUDE_PRO_TRACE_MAX_SIZE` 不再生效。`/cost` 也会显示轻量工具成功率。Trace 是 best-effort，写入失败不会影响 Agent 主循环。

## 限流：自动暂停，到点自动恢复

网关账户的 5 小时和每周限额用完时，不报错停下，而是暂停并显示倒计时（`✻ 5-hour limit reached · resumes at 23:41 (in 2h 13m)`，Esc 可取消），到重置时间重发同一个请求，任务接着做完。暂停期间可以直接输入 `/model <另一个模型>`（暂停时唯一能在任务进行中执行的命令）：暂停立即结束，这个请求改发给新模型，不用先按 Esc 再说"继续"。暂停超过一小时、提示词缓存已过期时，重发前会先清掉旧的工具结果和旧工具调用里的大段文本（和离开一小时后回来时一样），避免把整段对话原样重写进缓存。网关过载（529）同样先重试、再暂停等它恢复。最多等 6 小时；重置时间更远（比如周限额还有几天）时直接报错，并写明几点重置。

## 终端标题、状态行与窗口缩放

- **终端标题**：标签/窗口标题显示 `✳ <会话标题> | <目录> · <模型> · <effort>`（会话标题是**当前话题**：每次发消息后，后台让小模型（haiku）判断是否换了话题，换了就生成一个简短标题；"继续"之类的消息不会改标题。话题记在会话文件里，`/resume`、重启后仍在，`/resume` 列表也显示它。旧会话没有话题时，恢复时按最近一条提问生成。还没生成时显示第一条提问。最多 40 字，保证模型和 effort 不被窄标签截掉）。忙碌时前缀在 `⠂`/`⠐` 之间闪动，限流暂停时变 `⏸`，退出时恢复进入前的标题。`/model`、`/effort`、`/clear`、`/resume` 后自动更新。**VS Code**(1.140 起)只对它认得的 AI 命令行(claude/codex/copilot/gemini)把程序设置的标题显示在标签上(`terminal.integrated.tabs.allowAgentCliTitle`,默认开),其余一律显示进程名 `node`;它在 Windows 上靠 `node.exe` 命令行里的 `\claude-code\` 路径段识别它,所以监督进程用 `bin\claude-code\..\sev.js` 启动会话(目录不必存在,Node 自己化简 `..`)。不经过监督进程的启动方式(`SEV_NO_SUPERVISOR=1`)或 Linux/macOS 上,要在 VS Code 设置里把 `terminal.integrated.tabs.title` 改成 `${sequence}` 才能看到标题。
- **用户的提问**：带一条深灰色背景（横跨整个窗口宽度），和回复一眼就能分开。背景条是用当前背景色清除行尾（`\x1b[K`）画出来的，不靠补空格，窗口变宽变窄都正好铺满。
- **状态行**：终端没有常驻页脚。每次回答结束后打印一行 `✻ Done at 14:05 · worked 1m 3s · $0.12 (total $3.40) · ctx 45k/1M · opus-5-5 max`：完成时间、这一轮用时、这一轮的花费（括号里是对话累计）、上下文用量、模型和 effort。花费按官方价（和网关扣费同一张价目表，含 5 分钟/1 小时缓存写入、长上下文价）把每个请求算进去，子 agent、压缩、话题标题、WebFetch 都算，按 Esc 中断的请求按已读入的输入和估算的已输出部分算；记在会话文件里，重启、`/resume` 后接着累计，`/clear` 从零开始。`/cost` 第一行也显示它，`-p --output-format json` 的结果带本次运行的 `total_cost_usd`。不认识价格的模型（第三方端点的自定义模型）不计；网关上游分组倍率不是 1 的账户以网关流水为准。输入行下面只在需要马上知道时出现一行提示（再按一次 Ctrl-C 退出、本轮结束后重启、正在更新）。
- **缩放窗口**：拖动期间不重绘，停下约 80ms 后从左上角整屏绝对重绘一次，输入框不会再留下残影。注意：很短的会话里这次重绘会覆盖终端上方 shell 的内容。

## 自动重启：改了自己的代码马上生效

交互式会话运行在一个很薄的**监督进程**（`src/supervisor.js`，只用 Node 内置模块）之下，所以程序可以自己重启、加载自己刚改过的代码，不需要你退出再启动：

- **模型自己重启**：改完 `src/`、`bin/` 里的代码后，模型调用 `Restart` 工具。它先在一个临时进程里把新代码完整启动一遍（所有模块能加载、界面能画出来、工具定义和系统提示词合法）——**启动不起来就不重启**，把错误还给模型去修，修好再调用；通过后在**本回合结束时**重启，对话、待办列表、`/model`、`/effort`、排队的消息、输入框里没发出去的草稿、`/rewind` 检查点都带过去，新进程里模型收到一条"已重启"的提示后接着做（可用 `then` 指定重启后先验证什么）。只在**源码仓库**（有 `.git` 的克隆，包括 `npm link` 到它）里这样做：从 npm 装的副本没有版本控制、下次更新会被覆盖，那里不给模型 `Restart` 工具，系统提示词改成"不要改自己的文件，绕过问题并在最后说明缺陷，方便用户反馈"。
- **改了源码自动重启**：`src/`、`bin/` 下的文件变过，就自动做同样的检查并重启。本会话的回合进行中发生的改动（多半是它自己改的）在回合结束时加载；会话空闲时看到的改动是别处做的（另一个会话在改程序、编辑器），要等源码连续 3 分钟没有再变才加载，输入行下面会提示，急用可以 `/restart`——否则一个会话每改一步，其余打开的会话都跟着检查、重启一次，加载的还是改到一半的代码。npm 装好的新版本是完整的，不用等。检查不通过只提示错误、不重启。按 Esc 打断的那一回合不会触发。源码自动重启固定开启，旧 `CLAUDE_PRO_AUTO_RESTART` 不再生效。
- **手动**：`/restart`（别名 `/reload`），`/restart force` 跳过检查并无视后台任务。
- 后台 agent 会被重启杀掉，所以有它在跑时拒绝重启（可 `force`）。后台命令（`Bash` 的 `run_in_background`，比如开发服务器）不受重启影响：输出写在 `~/.sev/shells/` 里，新进程接管它，编号不变，没读过的输出还在。会话结束时它跟着结束；进程崩溃后 10 分钟没人接管的会被清理。5 分钟内重启超过 5 次视为死循环，拒绝。
- 重启之间终端保持原样（不退回 shell 提示符，原始模式不关），重启时敲的键不会丢；标签标题也不闪。
- 需要真正退出再启动的只有两种情况：改了 `bin/sev.js` 或 `src/supervisor.js`（运行中的监督进程是旧代码）；以及新代码启动不起来而你想强行重启。`-p`、管道、`config` 子命令不经过监督进程；`SEV_NO_SUPERVISOR=1` 也可以关掉它（环境变量，不是配置项）。
- `sev --self-check` 可以单独运行那个启动检查。

## 任务通知

在网页控制台左下角点铃铛开启或测试系统桌面通知，或用 `sev config set desktopNotifications on` 开启（`off` 关闭，默认关闭）。设置按用户保存，已有会话也会在任务结束时读取。通知由运行 Sev 的电脑发出，不依赖网页、浏览器权限或焦点。关闭网页后，只要任务仍在运行，结束时也会通知。远程页面不会在访问设备上发通知。

Windows 使用系统通知中心（注册当前用户的 `7bit.Sev` 通知身份）；macOS 使用系统通知，Linux 需要桌面环境和 `notify-send`。系统的勿扰模式和通知设置仍然有效。只显示项目名和任务状态，不显示对话正文。等待子 Agent、自动续跑、手动中断和非交互 `-p` 不通知；没有页内弹条或终端响铃。

## 本机 Web 控制台：sev web

在会话里输入 `/web`，或在终端运行 `sev web`（`--no-open` 只启动不打开浏览器），会在浏览器里打开 `http://127.0.0.1:7878`（端口被占用时换一个随机端口）。它和终端用的是同一份配置和数据，改动对新会话生效。

| 命令 | 运行方式 |
|---|---|
| `sev web` | 前台运行：终端保持占用，`Ctrl+C` 或关掉终端窗口就停止控制台。控制台加载新代码重启时终端自动接上 |
| `sev web -d` | 后台运行：启动后立即返回，一直运行到 `sev web stop`。控制台已经在前台运行时，把它转到后台 |
| `sev web stop` | 停止控制台；正在运行的后台会话下次启动时恢复 |

会话里的 `/web`、桌面快捷方式（`--app`）和脚本里（没有终端时）启动的控制台不占用任何终端，没有后台会话、没有打开的网页、没开远程访问 30 分钟后自己退出。

- **装成桌面应用**：控制台是可安装的网页应用。Chrome / Edge 地址栏会出现「安装」，「设置」菜单里也有「安装为桌面应用」；装好后有自己的窗口和图标，出现在桌面、开始菜单（macOS 是程序坞）。手机上用远程访问打开后，可以「添加到主屏幕」。只要页面在用，登录 cookie 就会自动续期。
- **布局**：左边是「工作区」，按项目目录分组列出会话，可以搜索和折叠。正在工作或等待回答的会话带状态点；鼠标停留显示目录和状态。右边是选中的会话。
- **新会话（后台会话）**：选择目录、模型和思考强度，再发送第一条消息（可以带图片）。模型和思考强度只应用于新会话，不修改全局设置。选「其他目录」时打开页面里的目录选择器（左边是主目录、桌面、各磁盘和最近的项目，右边逐级点进去，可以筛选），浏览的是运行 Sev 的电脑上的目录，远程访问时也一样。没在运行的会话，在它的输入框里发消息就会在后台接着运行。这些会话只在控制台里看和操作，不开任何窗口，也不用“结束”：想做别的就直接点开另一个对话。标题由模型按对话内容自动起，话题变了标题跟着变；对话页顶部的 ⋯ 菜单可以导出 Markdown、归档或删除。压缩上下文是自动的，也可以发 `/compact`；想在终端里接着用，在终端运行 `sev --resume <id>`。工作区里只有正在工作或在等你回答的会话带圆点。这样终端窗口都可以关掉，只用控制台（本机或远程访问）。
  - **都在控制台的进程里运行**（和 DeepSeek Harness 一样）：后台会话不再各开一个 Sev 进程和监督进程，每个会话省下 100 MB 以上（实测 8 个会话加控制台共约 75 MB），启动只要约 0.1 秒。每个会话的后台命令、REPL 解释器、浏览器标签互相分开，`/bashes` 只列自己的。
  - **加载新代码时一起重启**：源码改了、`/update` 装了新版本、模型调用 Restart、或用了 `/restart`，控制台等所有后台会话都空闲了（没有在回答、没有待回答的提问、没有在跑的后台 agent），再整体换成新进程，每个会话接着原来的对话、编号不变，打开的网页自动接上。后台命令（开发服务器等）不用等，也不会被停掉：新进程直接接管。侧栏会话和项目后面的「⌘ 数字」是正在后台运行的程序数，鼠标停留可以看到是哪些。要求重启的会话会收到提示，说明在等哪些会话。`/cd` 不需要新代码，只重启那一个会话。
  - **不分“运行中”和“已保存”**：点开任何一个对话，控制台就在 0.1 秒内把它接起来，直接是可以发消息、能切模型的实时页面。只是打开看看的对话不花钱：不请求标题，直到发出第一条消息。没人在看、也没在工作的会话，30 分钟后自动收起（对话已保存，再点开又接上），所以控制台里只留着真正在用的会话。
  - **自动恢复**：正在运行的后台会话记在 `~/.sev/web-running.json`。控制台进程意外退出（崩溃、被结束）后，下次启动时（`sev web`、`/web`，或开着远程访问的会话启动时）把它们全部恢复，`sev web stop` 停掉的也一样。出错记录在 `~/.sev/web-errors.log`。
- **在新对话中分支**：每个回答下面那行「完成 · 用时 · 花费 · 上下文」末尾的分支图标，把对话到这一轮为止的内容（消息、图片、每轮的完成行）复制成一个新会话，名字是「分支：原来的名字」，在同一个目录里马上运行并打开，可以从这里换个方向接着聊；原来的对话不受影响。新会话沿用原来的系统提示词，能接着用原来的提示词缓存。
- **在对话中查找**：对话页顶部的放大镜（或 Ctrl+F）在对话下方打开查找框，所有匹配的地方都高亮，当前那处颜色更深并滚到中间；Enter / Shift+Enter（或 ↓ ↑）前后跳，Esc 关闭。匹配在折起来的思考过程或长输出里时会自动展开；对话还在输出时结果跟着更新。选中一段文字再按 Ctrl+F 会直接查它。
- **会话**：运行中的会话实时显示，底部输入框可以发消息（输入 `@` 弹出文件、本机会话和其他电脑上会话的补全，输入 `/` 弹出命令，↑↓ 选、Tab 或 Enter 填入、Esc 关掉；选会话后接着写任务，回车就发给它）、粘贴/拖入/添加图片、拖入桌面应用快捷方式把目标路径填到光标处（不会启动应用或自动发送；浏览器拿不到路径时可用资源管理器的「复制为路径」）、停止当前任务、切换模型和推理强度；没在运行的会话显示完整记录，可以「在终端中继续」。
- **文件与终端（右侧面板，布局和 VS Code 一样）**：会话页右上角的面板按钮、Ctrl+P（找文件）或 Ctrl+\`（终端）在右边打开这个会话工作区的面板：左边文件树，右边编辑器，每个打开的文件在编辑器上方有自己的标签，终端在编辑器下方，也有自己的标签。面板顶部的按钮显示/隐藏文件树和终端；分隔线可以拖动（双击恢复）。面板窄（比如手机上）时，文件树按需盖在编辑器上，选了文件就收起。
  - **文件树**：逐级展开，显示期间自动刷新（agent 新建的文件会出现）；顶部按文件名模糊查找。右键或顶部按钮新建文件/文件夹、重命名（F2）时，和 VS Code 一样直接在树里输入名字（可以写 `lib/a.js` 连目录一起建），Enter 或点别处确定，Esc 取消；右键还能复制路径、在终端中打开。删除（右键或按 Delete）先在页面里确认，再移到回收站（Windows 的回收站、macOS 的废纸篓、Linux 用 gio；都不行时移到 `~/.sev/trash/files`），不会直接删掉；打开着的这个文件的标签随之关闭（有没保存的修改的除外）。单击文件只是打开，键盘留在文件树里（F2、Delete 直接用），双击或回车进入编辑器。编辑器标签右键可以关闭其他、在文件列表中显示、复制路径。
  - **源代码管理**（文件树下面，可以折叠、拖动高度，和 VS Code 一样）：当前分支和与上游的差距（↓拉取 ↑推送的数量），点分支名切换或新建分支；提交信息框（Ctrl+Enter 提交；没有暂存任何东西时按钮是「全部提交」，会先暂存全部更改）；「合并冲突」「暂存的更改」「更改」三组列表，每个文件和每组都能暂存、取消暂存、放弃更改（放弃前确认；新文件移到回收站）。点一个更改打开差异视图（在文件里标出删掉和加上的行，上一处/下一处跳转）。标题栏有刷新、拉取、推送，⋯ 里还有抓取、切换/新建分支。不是 Git 仓库时可以一键初始化。git 在后台查看状态时不加索引锁，不会和 agent 正在跑的 git 命令冲突；需要密码的推送会直接报错，不会卡住。
  - **编辑器**：点文件在内置编辑器（CodeMirror，按文件名高亮）里打开，Ctrl+S 保存，保持原来的编码（UTF-8、UTF-8 BOM、UTF-16、GBK）和换行（CRLF/LF）。agent 在磁盘上改了文件：没有未保存的修改就自动重新读取，有就提示，不会覆盖。图片直接显示；二进制文件和超过 5 MB 的文件不打开。
  - **终端**：真正的终端（Windows 是 ConPTY），在工作区目录里打开；终端栏的 + 新建，旁边的 ⌄ 选 shell：Windows 上可选 PowerShell、cmd、Git Bash，macOS/Linux 是 zsh、bash 等。Ctrl+\` 显示终端（没有就新建一个），光标已经在终端里时再按一次就隐藏，Ctrl+Shift+\` 新建。选中文字后 Ctrl+C 复制，Ctrl+V 粘贴。终端在单独的后台进程里运行（`~/.sev/web-pty.json`，日志在 `web-pty.log`），控制台更新、重启都不会中断，刷新或换一台设备打开网页，画面还在；关掉标签页才结束它。没有终端 3 分钟后这个进程自动退出。
  - 每个工作区有自己的一套（打开的文件、终端、文件树和终端是否显示），换个对话、下次打开都还在。侧栏项目行的 ⋯ 里也有「浏览文件」「新建终端」。远程访问时一样能用。
- **概览**：版本和更新、安装位置、默认模型、7bit.fun 余额、运行中的会话数、会话记录占用的空间。
- **全部会话**（在左下角「设置」菜单里）：所有项目的对话记录表格，可以搜索（会话名、第一句话、ID、目录）、按项目筛选、按时间/大小/花费排序；点开会话可看完整对话。
- **添加工作区**：工作区标题栏的文件夹图标打开同一个目录选择器，选一个目录，它会一直显示在侧栏里，还没有会话也在，点它右边的 + 就在里面新建会话。项目行的 ⋯ 里可以「从工作区移除」，只取消固定，目录和会话都不动。「删除工作区」会先在页面里确认一次（列出几个会话会进回收站、几个正在运行的会先停止），确认后把工作区从侧栏去掉、它的会话（包括已归档的）移到回收站，7 天内可以恢复；目录和里面的文件默认不动，在终端窗口里运行的会话不删。确认框里勾上「同时删除整个目录和里面的所有文件」，目录也一起删：移到系统回收站（能还原；太大放不进回收站的目录 Windows 会直接删掉），面板里开在这个目录的终端先关掉；磁盘根目录、主目录和桌面/文档/下载、系统目录、Sev 自己的目录（以及包含它们的目录）不能这样删。
- **搜索**：工作区标题栏的放大镜按会话名、目录查找，也查对话里说过的内容（比如一个域名、一段报错）：按内容找到的会话在名字下面显示那段话，搜的词高亮；点它打开会话并直接跳到这个词所在的地方（对话里的查找框打开着，可以接着找下一处）。只查消息本身（你说的、模型说的、工具调用和结果），不查系统提示词、图片数据；归档的会话不在里面。先用 ripgrep 找出含有这个词的会话文件，再从新到旧读出那一段，几百 MB 的会话记录也是零点几秒。
- **工作区菜单**：会话行右侧的 ⋯ 可以归档、复制 Session ID 或删除对话（先移到回收站，保留 7 天，可恢复）。项目行的 ⋯ 可以批量归档非运行中的会话；Windows 上还可以在资源管理器或已安装的 VS Code 中打开目录。远程访问时，窗口开在运行 Sev 的电脑上。
- **归档**：归档的会话从工作区收起，内容完整保留，**不会被按天数自动清理**，`/resume` 照样能找到；在「全部会话 → 已归档」里查看或取消归档。归档标记记在 `~/.sev/archived.json`，对话文件原地不动。
- 在网页上也能回答会话弹出的问题、展开完整工具输出。终端里启动的会话要在对应终端结束。
- **手动更新**：通过 npm 全局安装的版本会在网页打开时检查新版；发现更新时，点左上角版本号旁的 ↑，确认后才安装。已有任务运行时请等它们空闲；新版安装完成后控制台会在空闲时接续会话。终端仍可运行 `/update`，源码版用 Git 更新。
- **模型与供应商**：「添加供应商」连接 7bit.fun、各家供应商或自定义的 OpenAI/Anthropic 兼容接口（粘贴 Key → 列出模型 → 测试 → 保存，和 /connect 一样）。每个连接有自己的「名称」，默认是供应商的名字，可以改，显示在 tab 和模型菜单里。同一家可以连好几个账号：第二个 DeepSeek 的模型写成 `deepseek-2/模型`，7bit.fun 的第二个账号是 `7bit-2/模型`。每家一个 tab，tab 里能改名称、换 Key、断开，勾选会话菜单里要用的模型；上面设置默认模型和思考强度。Key 只显示开头和结尾。第一次打开控制台、还没有任何供应商时，会先提示去添加。
- **设置**：所有普通和高级设置，中文说明、当前生效的值和它来自哪一层，可以写到用户、项目或项目本地的设置文件，或恢复默认。
- **记忆与指令**：全局和各项目的 SEV.md（兼容 CLAUDE.md）、自动记忆，查看、编辑、删除（删除的文件移到 `~/.sev/trash/files`）。
- **扩展**：最上面是「内置工具」清单（每次请求发给模型的工具，写在程序里，不是 MCP；鼠标悬停看发给模型的原文）。下面是技能、子 agent、MCP 和 hooks，可以查看和编辑。MCP 一栏先列内置的能力（浏览器、联网搜索、抓取网页、文件系统、代码执行、进程管理、多会话协作：别的工具要装 MCP 才有，这里不用安装），再列你接入的外部 MCP 服务器（环境变量和请求头的值不显示）。「让 AI 新建」会打开新会话并预填要求（文件位置和格式），写上用途就交给模型去做；选了项目时放在那个项目里。
- **用量**：近 7/30/90 天按天、模型、项目统计的请求数、tokens 和按价格估算的花费（来自运行 Trace），以及花费最多的会话。

服务是整台电脑共用的一个进程，运行多久看它怎么启动的（见上面的表：前台、`-d` 后台，或 `/web` 启动的空闲 30 分钟后退出）；Sev 更新（或源码改动）后会自动换成新版本。只监听 127.0.0.1，只接受以 127.0.0.1/localhost 访问的请求，修改类请求必须来自控制台自己的页面；第一次用 `/web` 打开时地址里带一个令牌，之后换成 cookie（令牌在 `~/.sev/web.json`，只有你能读）。「记忆与指令」「扩展」里的编辑器只能打开指令、记忆、设置和扩展文件，打不开 `gateway.json`、`providers.json` 这类存 Key 的文件；右侧面板的文件和终端则和 agent 一样，能读写这台电脑上的任何文件、运行任何命令，所以控制台的登录（本机令牌、远程访问的密码）就是它的门槛。

## 远程访问：在手机上用这台电脑的控制台

远程访问使用**独立的控制台中继**，不需要连接模型供应商，也不用 7bit.fun 的 API Key。在本机控制台「远程访问」页填入中继管理员交付的服务地址和专用凭据，设置至少 10 位的网页密码，再开启。手机打开页面显示的 `https://<前缀>.<中继域名>`（例如 `https://yanzc.market3.fun`；电脑使用的中继控制地址是 `https://remote.market3.fun`），输入这台电脑的密码就能看会话、发任务、回答问题和改设置。若管理员开放改名，可以在同一页修改前缀。已有旧版地址？请先让管理员保留你的前缀、发放新凭据并切换域名路由；仅更新客户端不会迁移公网服务。[自建服务与迁移步骤](deploy/console-relay/README.md)。

开启后控制台服务常驻后台。想让电脑一开机手机就能连上，在「远程访问」页打开「开机自动启动」：登录系统后自动在后台运行 `sev web -d --no-open`（Windows 是「启动」文件夹里的快捷方式，macOS 是 LaunchAgent，Linux 桌面是自启动项；没有桌面的服务器页面上会给出一行 `crontab @reboot`）。

- **怎么连的**：本机控制台主动向所配置的中继建立 WebSocket。中继按域名找到相应电脑，把浏览器请求转回它的本机控制台。无需开放电脑上的公网端口。中继能接触转发的登录和会话内容，请只配置你信任的服务。
- **网页密码只在本机校验**：`~/.sev/web-remote.json` 中保存密码的 scrypt 哈希，不保存明文密码。中继凭据不是网页登录密码。登录页可以选「记住这台设备 30 天」，不勾就只保持 1 天。同一个 IP 连续输错 5 次锁 15 分钟，一小时内总共错 20 次就锁到这个小时结束。每次登录（成功或失败）都有记录。
- **管理**：也可以在本机终端用 `/web remote setup` 输入中继地址和令牌（令牌不回显），再用 `/web remote on` 开启。`/web remote` 看状态和地址，`/web remote rename` 改前缀（须运营方开放），`/web remote password` 改密码并让所有设备退出，`/web remote logout` 单独退出所有设备，`/web remote off` 关闭。「远程访问」页还能查看最近的登录。
- **保持在线**：开启后控制台服务不再空闲退出；电脑休眠、关机时打不开，Sev 的任何会话启动时会把它重新接上。
- **多台电脑**：由同一主人管理的电脑可以配置同一份中继凭据。多台同时在线时，打开地址先让你选电脑（记在 cookie 里），控制台「设置」菜单里也可以切换。
- **安全**：能登录就等于能在这台电脑上执行命令，密码要够强；从外网打开时控制台不接受 `/web` 的本机令牌，修改类请求必须来自这个域名的页面。

## 会话之间互发任务（本机和其他电脑）

每个交互会话都有一个名字（默认是目录名，`/rename` 不带参数时显示），别的会话可以给它发任务，它做完后回答自动发回来。

- **本机**：同一台电脑上开着的会话直接互通（经 127.0.0.1，不经过网络）。
- **其他电脑**：先把两台电脑**配对**一次（见下面），之后两边的会话就能互通。例如公司电脑上开着 Sev，在家里输入 `@公司 跑一下测试`，任务送到公司那台的会话，回答自动显示在家里这边。电脑名默认是主机名，用 `SEV_MACHINE_NAME=公司` 改成好记的名字（支持中文）。
- **输入 `@` 后按 Tab** 列出文件和会话的混合补全（本机的和其他电脑在线的会话都会列出），选文件可引用它，选会话再写任务回车即可：
  - `@文件路径`：引用文件；带空格的路径使用 `@"文件路径"`；
  - `@名字 任务`：向本机或远程会话发送任务；
  - `@电脑名/名字 任务`：向其他电脑上的指定会话发送任务；那台电脑只开着一个会话时直接 `@电脑名 任务`。
  - 文件和会话同名时，行首 `@名字 任务` 按会话处理；要强制引用文件可写 `@./名字`。
- **`@` 可以写在句子中间**：在空格后面打 `@` 再按 Tab 也会列出文件和会话；在发给当前 agent 的消息里提到 `@名字`，agent 会被告知那是哪个会话、怎么联系它。文件引用仍会展开为文件内容。输入法打出全角 `＆` 不再是会话语法。
- **`/rename 新名字`**：给当前会话改名（比如 `/rename web-server`），别的会话从此用 `@web-server` 找它；这个名字也成为对话标题（终端标签页、`/resume` 列表、网页），不再自动按话题改；`/resume` 这个对话时名字一起回来。
- **`/peers`**：列出本机和已配对电脑上在线的会话。模型也能用 ListPeers / MessagePeer 工具自己找别的会话分派任务。
- 回答会在对方这一轮做完后自动发回；对方正忙时，任务排在它当前工作之后。会话正好在重启时，中转替它暂存回答（1 小时；中转重启会丢失还没送达的消息）；对方电脑不在线时任务不会发出，直接告诉你。
- **配对（像远程桌面）**：跨电脑互发任务只在**配对过的电脑**之间进行，不需要任何账号，也和用哪家模型无关。
  - 在一台电脑上显示配对码：终端输入 `/pair`，或网页控制台「我的电脑 → 添加电脑」。配对码是 9 位数字，10 分钟内有效，输错 3 次就作废；
  - 在另一台电脑上输入它：终端 `/pair 482913706`，或网页「我的电脑 → 添加电脑 → 输入配对码」。两边随即显示「已与 xx 配对」；
  - 配对按电脑算：配对后，两台电脑上的所有会话（包括之后新开的）都能互相 @、互发任务；
  - 每台配对的电脑可以设成「直接执行」（默认）或「每次询问」：每次询问时，终端弹窗、网页控制台顶部（不论在看哪个页面）同时提醒，可以「允许这一次」或「拒绝」，发起方会先收到“已送达，等待对方授权”，10 分钟没人回答按拒绝处理；
  - 取消配对：网页「我的电脑」里点「取消配对」，或终端 `/devices remove 名字`。对方那边也会删掉本机（它不在线就等它上线后再通知）。

  **安全**：每台电脑有自己的设备身份（Ed25519 签名密钥 + X25519 加密密钥，保存在 `~/.sev/device.json`），配对记录在 `~/.sev/paired-devices.json`。配对码的后 6 位只在两台电脑之间用于 CPace 口令认证密钥交换（PAKE），中转服务器拿不到，也没法离线猜；配对时双方互相证明身份、交换公钥。之后的消息都用只有这两台电脑能算出的密钥端到端加密（AES-256-GCM），中转（7bit.fun 的网关，无需注册）只能看到谁和谁在通信、何时、多大，看不到内容，也伪造不了消息；它只把消息转给把发送方列为已配对的电脑，没配对的电脑什么也送不进来。别的电脑发来的“回答”只在本会话确实给那个会话发过消息、且还没收到回答时才接受；同一条消息只接受一次，重启后也记得。

## 完全访问与安全网

- **没有权限系统**：没有确认弹窗，没有 allow/deny 规则，也没有 `/permissions`。旧参数 `--dangerously-skip-permissions`、`--permission-mode`、`--allowedTools`、`--disallowedTools` 仍被接受但会被忽略，`--plan` 也是；settings 里残留的 `permissions` 字段也会被忽略。
- **没有计划模式**：想先看方案再动手，直接在消息里说（例如"先给方案，我确认前不要改代码"）。
- **检查点与 `/rewind`（或在空输入框连按两次 `Esc`）**：每条提问都会建一个检查点，Write / Edit / MultiEdit / NotebookEdit 修改文件前会先保存原样。菜单按时间列出这次会话的提问（最新的在最下面、默认选中），选一条后可以：**Restore code and conversation**（代码和对话都回到这条之前）、**Restore conversation**（只回退对话，文件不动）、**Restore code**（只恢复文件，对话不动）、**Summarize from here**（这条及之后的对话压缩成摘要，腾出上下文）、**Summarize up to here**（这条之前的压缩成摘要，之后的原样保留）、**Never mind**（回到列表）。回退对话或"Summarize from here"后，那条提问的原文（完整的，不截断）回填到输入框，可以改了再发，相当于删掉不想要的那段对话重新来。`/clear` 之后，菜单最上面多一项 `/resume <id> (previous session)`，可以回到 `/clear` 之前的对话（本进程内有效）。**Bash 命令造成的改动不会被记录**，所以模型被要求优先用文件工具改文件。
- **想要护栏时用 hooks**：`PreToolUse` 钩子仍然可以拦截任何工具调用，由你自己定规则（见下）。

**已经放开的限制**（Bash 默认超时、最长超时和输出上限固定为下表数值，不再读取旧配置；单次调用仍可指定超时）：

| 项目 | 以前 | 现在 |
|---|---|---|
| 单次输出 `max_tokens` | 32000 | 48000（网关按它预扣余额）；如果网关允许的更少，会从报错里读出真实上限并自动降下来 |
| Bash 默认 / 最长超时 | 2 分钟 / 10 分钟 | 10 分钟 / 1 小时 |
| Bash 输出返回给模型的上限 | 30000 字符 | 60000 字符，超出部分的全文保存到文件 |
| 单个工具结果上限（超出落盘） | 50000 字符 | 100000 字符 |
| `Read` 一次最多 | 2000 行、每行 2000 字符、总共 12 万字符 | 10000 行、每行 20000 字符、总共 40 万字符；加 `allow_large: true`不限行数和长度，只要上下文在自动压缩之前还放得下（同一批并行读取共用这份余量），放不下就拒绝并写明差多少 |
| `Glob` / `Grep` 默认返回条数 | 100 / 250 | 1000 / 1000 |
| `WebFetch` | 用当前会话选择的主模型做摘要（最多 4096 token），自动把 http 升成 https | `raw: true` 直接拿转换后的全文；摘要使用当前会话模型，上限 16000 token、页面上限 40 万字符；按原样请求 URL，localhost 和内网也可以；跳转之间保存 Cookie（不再出现 redirect count exceeded）；被反爬拦截（403、验证页）或内容要靠 JS 渲染时，自动改用无头 Chrome/Edge 打开（临时配置，不带你的 Cookie）；Cloudflare 人机验证、需要登录的页面会提示改用 Browser 工具 |
| 子 agent | 不能再派子 agent | 嵌套到 2 层 |
| `Bash` 的标准输入 | 一律关闭 | 可以用 `stdin` 参数喂入文本（回答提示、给脚本传数据） |
| 提示词里的限制 | “尽量少输出”“除非必要不要建文件”“不要强推/改 git 配置/amend” | 回答长度按任务需要；需要就建文件（测试、脚本、配置）；用户要求时可以做上述 git 操作 |

**刻意保留的**：`Edit`/`Write` 必须先 `Read`（防止覆盖没看过的改动，这是正确性保护，不是能力限制；`Write` 覆盖已有文件要求读过完整内容，只读了一部分时用 `Edit`；`--resume` 恢复会话时会按记录重建读取状态，读过之后被改动的文件需要重读）、"没被要求就不提交"、做不可撤销且没被要求的外部操作（强推、发布包、给外部服务发消息或花钱）之前先说一声。

## 功能

**工具**：`Bash`（持久 cwd、超时、后台运行、可喂 stdin）、`BashOutput`、`KillShell`、`Read`（行号、图片、ipynb）、`Write`、`MultiEdit`（一次调用改一个文件的多处，按顺序，要么全改要么全不改）、`Edit`（old_string 必须与文件当前内容唯一匹配：没 Read 过、或读后被命令改过的文件也能直接改，结果里会注明；replace_all 和 `Write` 仍要先读、并检测外部修改；只是时间戳变了、内容没变不算修改；保留 CRLF/BOM 和文件编码：UTF-8、带 BOM 的 UTF-16、GBK）、`NotebookEdit`、`Glob`、`Grep`（有 ripgrep 用 rg，否则用内置 JS 搜索：异步不卡界面，遵循 `.gitignore`/`.ignore`、`!` 排除 glob、`^`/`$` 行锚点、多行匹配、上下文行；PATH 上没有 rg 时自动用 VS Code 自带的 rg.exe；与 rg 不同的是它始终跳过 `node_modules` 等目录，除非 glob 里点名；模型误传的 `file_path` 当作 `path`，grep 的 `-l`/`-c` 当作输出模式）、`WebFetch`（也能读 x.com 上的单条帖子）、`WebSearch`（在网关上用当前会话选择的主模型自带的搜索，返回标题、链接、日期和带 [n] 出处标记的摘要；`allowed_domains: ["x.com"]` 搜 X 上的帖子，`["github.com"]` 搜 GitHub；当前模型没有搜索能力（走 Chat Completions 协议的供应商）或不可用时，退回抓取 DuckDuckGo/Bing 网页）、`TodoWrite`、`Task`（子 agent）、`TaskOutput`、`TaskStop`、`Skill`、`AskUserQuestion`，以及 MCP 工具。

**交互**
- 流式 Markdown 渲染（代码高亮、表格、中文宽度对齐），所有模型返回的思考过程始终展开显示，恢复会话时也会显示已保存的思考；`/verbose` 只切换工具输出详细度和压缩摘要，不影响思考显示
- `Esc` 中断；忙碌时输入的消息会排队并插入当前任务
- `!` Bash 模式、`#` 写入记忆（CLAUDE.md）、`\`+回车 或 `ctrl+j` 换行、粘贴大段文本折叠为 `[Pasted text #1 +42 lines]`
- **简洁的终端界面**：输入行就是一个 `> `（Bash 模式 `!`、记忆模式 `#`），没有边框、浮窗和常驻页脚；输出直接写进终端自己的滚动记录，用终端自己的滚动、选中、复制和查找（Windows Terminal 的 `Ctrl+Shift+F`）。输入行固定在窗口最底下。对话框（选模型、/rewind、提问）是不带边框的编号列表，`↑`/`↓` 或数字选择，`Enter` 确认，`Esc` 取消。**补全按 Tab**（像 shell）：只有一个匹配时直接补上，多个时先补上共同前缀并列出候选，再按 `Tab`/`↓` 在候选里移动，`Enter` 选中，`Esc` 关闭；列表打开时继续输入会跟着过滤。`Ctrl+V` 粘贴剪贴板文字（剪贴板里只有图片时作为图片附加），`Alt+V` 优先附加剪贴板图片。项目管理、看会话、改配置用网页控制台（`sev web`）
- `ctrl+c` 或连按两次 `Esc` 清掉的草稿不会丢：在空输入框按 `↑` 找回（连同粘贴的文本和图片），中间发过别的消息也可以
- `@` 同时补全文件和本机/远程会话：文件引用走 `Read` 工具，等于模型自己读了这个文件。最多带前 2000 行（被截断时会明确告诉模型，并把该文件记为"只读了一部分"，之后 `Write` 不会去覆盖没给它看过的行）；图片作为图片附加；二进制文件和超过 512KB 的文本会被跳过并提示原因；`@目录` 列出目录内容；行首 `@会话 任务` 把任务发给另一会话
- 上下文用满上游输入上限时自动压缩（留出写摘要要用的余量：窗口的 5%，最多 4 万 token，这样摘要请求能读缓存而不是因超长被拒），不再读取 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`；子 agent 定义的 `autoCompactWindow` 仍有效，也可手动 `/compact`
- 会话自动保存到 `~/.sev/projects/`，`sev -c` 继续上次，`sev -r` 选择历史会话

**`/cd <目录>`**：换工作目录，对话接着进行。目录可以是绝对路径、`~`、相对当前目录的路径；不存在或不是目录时报错（不会创建）。会话在新目录里重启一次（约一秒），新目录的项目设置、CLAUDE.md、记忆、git 状态、`@` 文件/会话补全、输入历史都换成新目录的；对话、模型、effort、待办不变。会话记录跟着搬到新目录下，在新目录里 `/resume` 能找到。用 `/rename` 或 `--name` 起过的名字保留，默认按目录取的名字换成新目录名。任务进行中不能切换。

**斜杠命令**：`/help` `/cd` `/rename` `/peers` `/pair` `/devices` `/web`（`/web remote …`）`/clear` `/compact` `/config` `/model` `/effort` `/status` `/cost` `/trace` `/context` `/init` `/review` `/memory` `/tasks` `/rewind` `/skills` `/resume` `/todos` `/agents` `/mcp` `/bashes` `/verbose` `/export` `/doctor` `/exit`。技能也可以直接用 `/技能名 参数` 运行。

**记忆**：自动读取用户目录 `~/.sev/SEV.md`，以及项目各级目录的 `SEV.md`、`.claude/CLAUDE.md` 和 `SEV.local.md`。没有 `SEV.md` 或 `SEV.local.md` 时分别沿用原来的 `CLAUDE.md` 和 `CLAUDE.local.md`；某一级没有项目指令时才读 `AGENTS.md`，避免重复。

**自动记忆（跨会话）**：每个项目有一个由 agent 自己维护的记忆目录 `~/.sev/projects/<项目>/memory/`。它会把你的偏好、纠正过的做法、项目约束等写成一条条小文件，并在 `MEMORY.md` 里建索引；每次新会话开始时索引自动载入。直接说"记住……"或"忘掉……"即可；`/memory` 查看；`SEV_DISABLE_AUTO_MEMORY=1` 关闭。

**Skills**：`<目录>/skills/<名字>/SKILL.md`，frontmatter 写 `name` 和 `description`，正文是指令。搜索 `~/.sev/skills/`、`<项目>/.claude/skills/`、`<项目>/.sev/skills/`（项目级覆盖用户级）。模型发现任务匹配某个 skill 的描述时会通过 `Skill` 工具自动加载它；你也可以直接用 `/<skill 名> [参数]` 调用，`/skills` 列出全部。

**子 agent**：内置 `general-purpose`、`Explore`、`Plan`；自定义 agent 放在 `.claude/agents/*.md` 或 `~/.sev/agents/*.md`（frontmatter：`name`、`description`、`tools`、`effort`（low/medium/high/xhigh/max）、`autoCompactWindow`（这个 agent 自己的自动压缩窗口，token 数）、`model: decision`（见下））。模型调用 `Task` 时可以给单个子 agent 指定 `effort`，优先于 agent 定义里的，定义里的又优先于会话的。子 agent 都用会话当前的模型，决策模型的那几个除外。

**决策模型**：设置 `decisionModel`（如 `/config set decisionModel 7bit/claude-fable-5-2`，留空或 `off` 关闭）后，会话照常用自己的模型干活，三个子 agent 改用这个更强的模型：`Plan`（实现方案）、`architect`（难以撤销的架构/设计决策：数据格式、协议、接口、依赖、并发模型、涉及安全/钱/数据的选择，或同一个问题试了两次没解决）、`reviewer`（重要改动或一个里程碑做完后，从全新上下文读 diff 审查）。后两个只在设了决策模型时才有。它们不带主对话的上下文，自己读代码，所以花费不随对话变长而上涨；`Task` 那一行会显示所用模型和这次的花费（如 `Done (fable-5-2 · 14 tool uses · 61.2k tokens · 95.3s · $1.42)`）。自定义 agent 在 frontmatter 里写 `model: decision` 也用它；其他 `model` 值不起作用。

**后台子 agent**：模型可以用 `Task` 的 `run_in_background: true` 把子 agent 放到后台，自己继续干别的。子 agent 完成后，结果会作为 `<task-notification>` 自动送回；如果当时主 agent 空闲，会自动开启新的一轮来处理结果。`TaskOutput` 用于提前等待结果，`TaskStop` 用于取消；`/tasks` 列出所有后台 agent，`/tasks kill agent_1` 停止其中一个。`-p` 模式会等所有后台 agent 结束后再退出。

**大输出落盘**：工具结果超过 10 万字符时，全文会保存到 `~/.sev/projects/<项目>/tool-results/`，只把预览和文件路径发给模型，模型可以再用 `Read`/`Grep` 按需查看。Bash 输出被截断时同样会保存全文。超过 7 天的旧文件在启动时自动清理。

**Hooks**：`settings.json` 里的 `hooks`：`PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop`。事件内容以 JSON 从 **stdin** 传给脚本（同时放在环境变量 `SEV_HOOK_INPUT`，另有 `CLAUDE_PROJECT_DIR`）；退出码 0 = 通过（stdout 作为附加上下文），2 = 拦截（stderr 反馈给模型；`Stop` 则让模型继续干活），其他 = 仅警告。当护栏用的 hook 加上 `"onFailure": "block"`：启动不了、超时或以其他退出码结束时按拦截处理，而不是放行。hook 输出里的 `<system-reminder>` 标签会被转义，冒充不了系统提示。

```json
{ "hooks": {
  "PreToolUse":  [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "node scripts/no-rm-rf.js" } ] } ],
  "PostToolUse": [ { "matcher": "Edit|Write", "hooks": [ { "type": "command", "command": "npm run check --silent" } ] } ]
} }
```

**MCP**：项目 `.mcp.json` 或 settings 中的 `mcpServers`，支持 stdio 和 streamable HTTP：

```json
{ "mcpServers": {
  "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
  "remote": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${TOKEN}" } }
} }
```

## 浏览器

`Browser` 工具操作你自己的 Edge/Chrome，带着你的登录状态，网站不用再登录一次。先在 Edge 的 `edge://inspect/#remote-debugging`（Chrome 是 `chrome://inspect/#remote-debugging`）里打开允许远程调试。浏览器对每个新连接都会弹窗问“是否允许远程调试”（没有“始终允许”），所以连接由一个后台小进程（`src/browser/broker.js`）替所有 Sev 会话保持：每个浏览器实例只需点一次“允许”，Sev 重启、新开会话都沿用这个连接，不再弹窗。最后一个用它的会话退出 10 分钟后，后台进程才断开连接并退出；之后再用浏览器会重新问一次。

**指定标签页**：在消息里写网址或标题里的字（例如“操作 YouTube 那个标签页”），模型在当前连着的浏览器里按标题和网址找到它。标签页 ID 是 `t` 加浏览器内部 ID 的前几位，只要标签页没关就不变：重新连接或 Sev 重启后，同一个 ID 还是同一个标签页，所以也可以直接在消息里写“用 t3f9a”。标签页关了，ID 就失效并报错，不会落到别的标签页上。

用过的浏览器实例会记住：Sev 重启后，模型下一次用浏览器时自动连回这个实例，对话里的标签页 ID 仍然有效。没用过时，自动选第一个开了远程调试的浏览器（按 Edge、Chrome、Brave、Chromium 的常用数据目录，再到用独立数据目录运行的实例）；想用某一个，在消息里说（例如“用 Edge”）。

## 非交互模式

```bash
sev -p "解释一下 src/core/agent.js"                  # 只输出最终回答
cat error.log | sev -p "这个报错是什么原因"
sev -p --output-format json "..."              # JSON 结果（含 token 用量）
sev -p "只调研，给出重构方案，不要改文件"     # 只出方案：在消息里说就行
```

## 快捷键

| 按键 | 作用 |
|---|---|
| `Enter` | 发送 |
| `\` + `Enter` / `ctrl+j` / `alt+enter` | 换行 |
| `Esc` | 中断当前任务；连按两次：有文字时清空输入，输入框为空时打开回退菜单（同 `/rewind`） |
| `ctrl+c` | 中断 / 清空输入 / 连按两次退出 |
| `ctrl+v` | 粘贴剪贴板文字（只有图片时附加图片） |
| `alt+v` | 附加剪贴板图片（没有图片时粘贴文字） |
| `ctrl+l` | 清屏 |
| `↑` / `↓` | 在多行输入（包括自动折行的长文字）里上下移动光标；光标在第一行时 `↑` 先移到开头、再按才翻到上一条历史消息，`↓` 在最后一行同理 |
| `Tab` | 补全 `/命令`、`@文件`、`@会话`：一个匹配直接补上，多个时列出，`Tab`/`↓` 选下一个，`Enter` 选中，`Esc` 关闭 |
| `?` + `Enter` | 列出快捷键 |

## 开发

GitHub Actions（`.github/workflows/test.yml`）在 Ubuntu、macOS、Windows 上用 Node 22 和 24 跑 `npm run check`。这个自检会以 `--self-check` 启动程序，确认模块能够加载并且界面可以启动。

```bash
npm run check                 # 启动自检，不连接真实账户
```

```
bin/sev.js        入口；交互式会话在这里交给监督进程
src/main.js              参数解析、config 子命令、模式分流
src/config.js            配置加载（settings.json / 环境变量）与模型解析
src/supervisor.js        监督进程：子进程以退出码 75 请求重启时重新启动它，只用 Node 内置模块
src/restart.js           重启的程序侧：交接的状态、启动检查（runSelfCheck）、监视源码、重启提示
src/selfcheck.js         `--self-check`：在假终端里把整个程序启动一遍，检查工具、系统提示词和 io 接口
src/updater.js           /update：查 npm、安装新版本
src/core/                Agent 与会话，不依赖终端：
  agent.js               Agent 循环：工具调度、并行只读工具、中断、自动压缩
  runtime.js             把配置、工具、MCP、hooks、子 agent 组装成一个会话的运行时
  io.js                  Agent/工具与界面之间的 io 接口清单（自检按它检查三种实现）
  session-control.js     会话的工作状态：正在做什么、怎么停、排队的消息、打开的问题
  session.js             JSONL 会话、工具结果、自动记忆目录
  prompts.js context.js  系统提示词与环境快照；compaction.js work-state.js 压缩
  checkpoints.js         检查点与 /rewind；filestate.js 恢复会话时重建"已读文件"状态
  hooks.js tasks.js      Hooks 运行器；后台子 agent 注册表与完成通知
  mcp.js shells.js       MCP 客户端（stdio / HTTP）；后台命令的登记、接管与清理
  agents.js trace.js cache.js  自定义 agent/skill、运行记录、提示词缓存规则
src/providers/           模型厂商：
  api.js                 Anthropic SDK 封装：流式、重试、effort/thinking 参数
  providers.js           /connect 的厂商与连接；transports.js 调度 Responses、Chat Completions、Messages 独立传输
  gateway.js             7bit.fun 网关的登录和模型列表；ratelimit.js 限流等待；pricing.js 价格
src/session/             会话内核（终端和网页控制台都是它的客户端）：
  kernel.js              SessionKernel：对话、回合、排队、命令、Agent 的 io；不碰屏幕和进程，问它的持有者
  events.js live-view.js 会话发出的事件表；网页实时视图把事件转成页面协议
  peers.js page.js handover.js  会话互发与授权；中转连接与页面指令；重启时交出与接手
src/remote/              会话之间与跨电脑：
  peers.js               本机会话之间的消息（注册表 + 127.0.0.1 小 HTTP 服务）
  devices.js pairing.js relay.js  设备身份与端到端加密、9 位配对码（CPace）、网关设备中转
  live.js remote.js      网页控制台的实时视图：事件流与对话条目（归约函数在 web/js/transcript-model.js）
src/tools/*              各工具实现（含 Skill、NotebookEdit、Restart）
src/ui/*                 终端 UI：屏幕、输入框、对话框、Markdown 渲染、斜杠命令（commands.js）、-p 输出（print.js）
src/ui/repl.js           App：终端里的会话，持有一个 SessionKernel，画它的事件、读按键；app-reload.js 源码监视与 /update
src/web/*                本机 Web 控制台（sev web / /web）：服务端、API、页面，远程访问的密码和隧道；页面脚本是 src/web/js/ 下的原生 ES 模块（不需要构建）
src/console-relay/*      独立远程控制台中继（bin/sev-remote.js）；不依赖模型网关
src/browser/* src/utils/*  Browser 工具的 DevTools 连接；通用工具函数
```

## 其他说明

WebSearch 依赖网关：没有网关时只能抓取 DuckDuckGo/Bing 网页，而它们常把程序当爬虫拦下（DuckDuckGo 返回 202，Bing 只按查询的第一个词搜），结果可能离题。GitHub 相关的查询，系统提示词让模型优先用 Bash 跑 `gh`（需要已安装并登录）。检查点只覆盖文件工具的修改，不覆盖 Bash 命令造成的改动。

## 历史

旧名 ccc，最后一版保存在 git 标签 `ccc-last`。
