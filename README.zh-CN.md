# openchamber-droid-connector

[English](README.md) | **简体中文**

让 [OpenChamber](https://github.com/btriapitsyn/openchamber) 与 **OpenCode Desktop 2.6.6（Rune）** 把 [Factory Droid](https://factory.ai) 当作后端使用。

适配器对外模拟 OpenCode 的 HTTP + SSE 服务(内置终端另走 WebSocket),对内通过官方 `@factory/droid-sdk` 驱动 `droid`。同一个服务同时支持两套客户端协议:

- **V1 API**:OpenChamber 1.24.x,通过 `settings.opencodeBinary` 把它当作 `opencode serve` 来启动。
- **V2.6 API**:OpenCode Desktop 2.6.6,即 Rust 原生的 **Rune** 客户端:Basic Auth、Bootstrap/目录、会话 CRUD 与流式输出、权限与表单桥接、附件/Blob、文件系统/VCS/Worktree、上下文用量与 Factory 配额,以及基于 WebSocket 的持久化 PTY。

基于 [qingzhu521/openchamber-pi-connector](https://github.com/qingzhu521/openchamber-pi-connector)(MIT)改造,后端由 pi 换成 Droid。

## 要求

- 平台:V1(OpenChamber 1.24.x)跨平台(Linux、macOS、Windows,Windows 使用 `bin/opencode-droid.cmd`);V2.6(Rune 2.6.6)支持 Linux 和 Windows,macOS 未验证。
- Node 22+
- 已安装的 `droid`,以及一个 **Factory API key**。`@factory/droid-sdk` 读不到 `droid` 命令行的登录态,所以必须提供 key,二选一:
  - 环境变量 `FACTORY_API_KEY`
  - 把 key 写进文件 `~/.config/openchamber-droid-connector/api-key`(路径可用 `OCDROID_KEY_FILE` 改);`bin/opencode-droid` 启动时读取它
- V1:OpenChamber 1.24.x(`@openchamber/web@1.24.2` 已联调;1.x 的最后一个版本)
- V2.6:OpenCode Desktop 2.6.6(Rune),或其他使用同一套 API 的客户端

## 安装

```bash
npm install        # 同时会编译出 dist/
mkdir -p ~/.config/openchamber-droid-connector
printf '%s' 'fk-...' > ~/.config/openchamber-droid-connector/api-key && chmod 600 ~/.config/openchamber-droid-connector/api-key
```

`bin/opencode-droid` 优先运行编译好的 `dist/cli.js`(启动更快);没有 `dist/`,或 `src/` 里有比它更新的文件时,自动改用 `tsx` 跑源码,所以 `git pull` 后不重新编译也不会跑到旧代码。Windows 上的 `bin\opencode-droid.cmd` 只要有 `dist/` 就直接运行,pull 后需重新编译。

## 连接 OpenChamber 1.24.x(V1 API)

```bash
# OpenChamber 的 settings.json:
#   { "opencodeBinary": "/绝对路径/bin/opencode-droid" }
# 或设置环境变量 OPENCODE_BINARY
OPENCHAMBER_DATA_DIR=~/.config/openchamber-droid openchamber --port 3901
```

## 连接 OpenCode Desktop 2.6.6(V2.6 API)

> Linux 使用仓库内附带的 `squashfs-root/AppRun`;Windows 使用已安装的 OpenCode Desktop,见下面的 Windows 一键启动。macOS 未验证。

启动适配器。设置了 `OPENCODE_SERVER_PASSWORD` 时强制 Basic Auth,Rune 的用户名固定为 `opencode`:

```bash
export OPENCODE_SERVER_PASSWORD="dev-local-password"
bin/opencode-droid serve --hostname 127.0.0.1 --port 4096 --directory /path/to/workspace
```

再让 Rune 连过来:

```bash
OPENCODE_NO_LOCAL_SERVER=1 \
OPENCODE_SERVER_URL="http://127.0.0.1:4096" \
OPENCODE_SERVER_PASSWORD="dev-local-password" \
./squashfs-root/AppRun
```

也可以直接在 Rune 界面里点 **Add server**,填地址和密码。`opencode-droid --version` 默认输出 `opencode v2.6.6`,以通过桌面端的版本兼容检查(可用 `OCDROID_CLI_VERSION` 覆盖)。

### 一键启动(Linux,附带 Rune)

当前仓库附带解包后的 Rune 时,Linux 可直接运行:

```bash
npm run build
bin/launch-opencode-rune-droid.sh
```

脚本会启动适配器、为每个 profile 生成一次 Basic Auth 密码(保存在 `<profile>/.server-password`,权限 0600,不打印),等待 `/api/info` 就绪,再用独立 profile 启动 Rune(通过 Rune 自带的 `RUNE_DIRS_ROOT` 隔离,Rune 打开的外部程序如浏览器仍使用用户自己的配置);Rune 退出后自动停止适配器。同一 profile 的 Rune 已在运行时脚本会拒绝启动,若同地址已有使用该密码的适配器则直接复用。默认使用当前目录作为工作区、`127.0.0.1:4096` 作为服务地址。

```bash
# 指定工作区、端口或 Rune 可执行文件
OCDROID_DIRECTORY=/path/to/project OCDROID_PORT=4100 \
RUNE_APP=/path/to/AppRun bin/launch-opencode-rune-droid.sh

# 查看全部环境变量开关
bin/launch-opencode-rune-droid.sh --help
```

该脚本面向 Linux 的 `squashfs-root/AppRun`;Windows 请用下面的启动器。

### 一键启动(Windows)

装好 OpenCode Desktop 后,运行 `bin\launch-rune-droid.cmd`(在终端里运行或直接双击):

```bat
set OCDROID_DIRECTORY=D:\path\to\project
bin\launch-rune-droid.cmd
```

启动器通过 `opencode://` 协议注册或 `%LOCALAPPDATA%\Programs\ai.opencode.desktop` 找到桌面端(可用 `RUNE_APP` 指定),按桌面端自身版本号对外报告,profile 放在 `%USERPROFILE%\.local\state\opencode-rune-droid`,桌面端退出后停止适配器。启动前先关掉已在运行的 OpenCode Desktop。工作区默认是当前目录。其他系统用 `bin/launch-rune-droid.sh` 启动同一个启动器。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `OCDROID_MODEL` | 默认模型,缺省取 `~/.factory/settings.json` 的 `sessionDefaultSettings.model` |
| `OCDROID_AUTONOMY` | 覆盖 Droid 自主级别(`off` / `low` / `medium` / `high`);未设置时继承 Droid 的 `settings.json` 默认值 |
| `OCDROID_AGENT` | 暴露的 agent 名,默认 `build` |
| `OCDROID_TOOL_MODE` | Droid 的工具执行模式:缺省 `direct_only`(工具逐个直接调用);设为 `script_only` 启用 Programmatic Tool Calling,见下 |
| `OCDROID_STATE_DIR` | 适配器状态目录(归档标记、模型记忆、已保存的审批规则),默认 `~/.config/openchamber-droid-connector` |
| `OCDROID_KEY_FILE` | 存放 Factory API key 的文件,默认 `~/.config/openchamber-droid-connector/api-key` |
| `OCDROID_DEBUG` | 设为 `1` 时把每个 HTTP 请求(方法、URL、状态码、耗时、列表条数)写入日志 |
| `OCDROID_DEBUG_LOG` | 上述日志文件,默认系统临时目录下的 `openchamber-droid-debug.log` |
| `OCDROID_DEBUG_BODY` | 设为 `1` 时同时记录 V2.6 的请求体(可能包含消息正文) |
| `OCDROID_DEBUG_NOTIFICATIONS` | 文件路径;设置后把 Droid 的每条原始通知(类型、id、适配器当时的回合状态)追加到该文件,用于排查"某段输出没有实时显示" |
| `OCDROID_PLUGINS` | 设为 `0` 则不加载 `OPENCODE_CONFIG_CONTENT` 里的插件工具 |
| `OCDROID_CLIENT_MCP` | 设为 `0` 则关闭 OpenCode Desktop 的 `client-mcp` 桥接(桌面端的浏览器、设置等工具) |
| `OCDROID_PRELOAD_TOOLS` | 逗号或空格分隔的预加载工具列表(如 `mcp:niubash`),新会话首轮即可直接调用,无需 `ToolSearch`;失败时默认记录日志并降级(设 `OCDROID_PRELOAD_STRICT=1` 改为报错)。Windows 上未设置时默认为 `mcp:niubash` |
| `OCDROID_DISABLED_TOOLS` | 逗号或空格分隔的禁用工具列表(如 `Execute`) |
| `OCDROID_ENV_FILE` | 可选的 `KEY=VALUE` 环境配置文件,默认 `~/.config/openchamber-droid-connector/env`(不覆盖已设置的环境变量,方便桌面端启动时配置) |
| `OCDROID_SYSTEM_APPEND` | 追加到新会话系统提示词的文字,缺省让 Droid 用用户的语言回答(含 AskUser 的问题/选项与计划正文);设为空字符串则不追加。只对新建会话生效,Droid SDK 恢复旧会话时不能设置系统提示 |
| `OCDROID_V2_VERSION` | `/api/info` 对外报告的版本号,默认 `2.6.6` |
| `OCDROID_CLI_VERSION` | `--version` 输出的版本号,默认 `2.6.6` |
| `OCDROID_WORKTREE_DIR` | V2.6 Worktree 的存放目录,默认 `~/.local/share/opencode-droid/worktrees` |
| `OCDROID_PTY_KEEPALIVE_MS` | 覆盖终端 WebSocket 的 keepalive 间隔(默认 20 秒,主要供测试使用) |
| `OPENCODE_SERVER_PASSWORD` | 设置后 V2.6 请求必须带 HTTP Basic Auth(`opencode:<密码>`);不设置则不校验,启动日志会说明 |

## 命令审批(niubash)

对经由 niubash MCP(`niu_exec`)执行的 shell 命令,选择**始终允许**会把指令级规则按项目保存到 `OCDROID_STATE_DIR` 下的 `permissions-saved.json`。之后只有当命令的每一部分都被已保存规则覆盖时,才不弹窗直接放行。

- 只有固定名单里的命令(如 `ls`、`grep`、`git status`、`gh pr view`)能记成 `命令 *`。解释器、包装命令、未知工具、带环境变量前缀的命令按原文记忆。
- 名单里的 `git`、`find`、`sort` 等参数会影响行为的命令,当选项会写文件或执行程序,或参数里有 `$`、`{`、未加引号的 `*`、`?`、`[` 时,同样按原文记忆。
- 命令替换、heredoc 等适配器无法可靠解析的写法,永远不自动放行、也不保存。
- 旧版本保存的规则按同样标准检查,`python *` 这类宽规则不再生效。
- 沙箱和 Droid Shield 违规请求一律弹窗。

这套规则只用来减少弹窗,不是安全边界。规则只看命令文本,不看执行目录:`cd other-repo && git status` 会被 `cd *` 加 `git status *` 放行,而那个仓库的 git 配置可以执行程序。

如果你的 niubash MCP 带有负责放行的 `PreToolUse` 钩子,Droid 只会就钩子没放行的调用询问适配器。

## Programmatic Tool Calling(`script_only`)

默认情况下适配器让 Droid 直接逐个调用工具(`direct_only`)。设置 `OCDROID_TOOL_MODE=script_only` 后,Droid 会把一轮里的多个工具调用写进一段 JavaScript,通过它的 `Script` 工具一次执行,可并行、可带循环和条件。

```bash
# 在启动 OpenChamber/Rune 的脚本里(适配器继承其环境)
export OCDROID_TOOL_MODE=script_only
```

也可以把 `OCDROID_TOOL_MODE=script_only` 写进环境配置文件(`OCDROID_ENV_FILE`)。

修改后需重启桌面客户端。执行模式在创建会话时确定,已有会话保持原来的模式。

`script_only` 下,脚本内部的工具调用会在 `PreToolUse` 钩子看到之前就先请求权限,钩子无法替这些调用预先放行。

界面上的表现:

- 脚本里调用的 Execute、Read、Edit 等仍显示为各自独立的普通工具卡片,权限询问也归属到对应的卡片;`Script` 外壳本身默认隐藏。
- 只有外壳自己出了错、没有任何内部调用(纯 JS 计算)时,才显示一张 `script` 卡片。
- 脚本源码和 `console.log` 输出目前在界面里看不到;历史恢复(重启后)与实时显示一致。

确认是否生效(Linux):

```bash
# 第一条只能看到启动时设置的变量,看不到环境配置文件里的
tr '\0' '\n' < /proc/<适配器进程pid>/environ | grep OCDROID_TOOL_MODE
# 会话文件里出现 "name":"Script" 与带 script_execution 的内部调用,即发生了 PTC
grep -c script_execution ~/.factory/sessions/<目录>/<会话>.jsonl
```

## 子智能体与便宜模型

Droid 的 `Task` 工具可以启动子智能体(内置 `explorer`、`worker`,或自定义 droid)。适配器下它们在后台运行,Droid 会在子智能体完成后自动开一轮来汇报,这一轮会在界面里正常显示(忙碌/空闲、流式文字、工具卡片)。后台命令(`Execute` 的 fireAndForget)和后台脚本结束后触发的汇报回合同理;后台脚本运行期间,脚本里嵌套的工具调用不会让会话变成忙碌。

子智能体用哪个模型只能通过配置决定,`Task` 调用本身不能临时指定模型:

- **按档位**:在 `~/.factory/settings.json` 写 `subagentModelSettings`。`explorer` 走 light 档,`worker` 走 medium 档,不写则继承主模型
  ```json
  { "subagentModelSettings": { "lightModel": "claude-haiku-5-5", "lightReasoningEffort": "low" } }
  ```
- **按自定义 droid**:在 `~/.factory/droids/*.md`(或项目里的 `.factory/droids/`)建文件,frontmatter 写 `model:`,显式指定的模型优先于档位
  ```markdown
  ---
  name: haiku-helper
  description: 简单、便宜的任务
  model: claude-haiku-5-5
  tools: read-only
  ---
  简洁地完成被交给的任务。
  ```
  之后在提示里点名即可:"用 haiku-helper 子智能体去查 xx"。可用的模型 id 见模型选择器或 `droid` 的模型列表。

两种方式都已在适配器下实测(`direct_only` 与 `script_only`):子会话的 `~/.factory/sessions/<目录>/<子会话id>.settings.json` 里的 `model` 即实际使用的模型。

## 已支持

- 会话创建/列表/改名/归档/删除;会话来自 `~/.factory/sessions`,重启后历史与工具部件可恢复,并能续聊
- 流式文本、思考内容、工具调用(Execute→bash、Read、Create→write、Edit、Grep、Glob 等)
- 权限询问:`permission.asked` → `POST /permission/{id}/reply`(once / always / reject)
- Droid 的 `AskUser` 显示为提问卡片(单选/多选/自定义输入),回答后交还给 Droid;关闭提问相当于取消
- 计划模式:智能体列表里的 `plan` 对应 Droid 的 spec 模式。Droid 提交计划后,以"Plan approval"提问卡片显示计划和可选的执行方式(逐项确认 / 自动执行低、中、高风险操作 / 继续修改计划);选回 `build` 即回到普通模式
- OpenChamber 自带的工具(`openchamber`:项目/会话/定时任务;`openchamber_web`:内置浏览器面板)。适配器读取 `OPENCODE_CONFIG_CONTENT` 里的本地插件文件,把插件的工具作为 MCP 工具提供给 Droid,调用时带上会话目录。Droid 对这类工具默认会先询问权限(显示为 `mcp`),可选"总是允许"。只支持本地插件文件(`file://` 或绝对路径),不支持 npm 包名;`OCDROID_PLUGINS=0` 可关闭
- 子智能体、后台命令、后台脚本结束后 Droid 自动发起的汇报回合会实时显示(见上节)
- 工作中途发消息(插入):智能体忙碌时发送的消息会排进 Droid 的队列,在它下一次调用模型之前并入当前回合,不用等回合结束;界面里先显示用户消息,被采纳后新开一条助手消息来回复。这用的是 Droid SDK 会话的内部客户端(非公开 API),调用失败时退回为"等当前回合结束(最多 15 秒)再发"。点了停止之后、压缩进行中发的消息不会插入。停止时还在队列里的消息会被 Droid 丢弃,需要重发
- 模型切换(含推理强度)、中止(interrupt);模型列表带上下文长度、推理强度、模态信息
- 上下文用量:取 Droid 最近一次模型调用的 token 数
- `/compact`:压缩上下文;Droid 自己触发的自动压缩也会实时显示。摘要显示为可折叠的 `compact` 卡片,重启后历史一致
- Droid 的 `TodoWrite` 显示为 todo 列表,重启后可恢复
- 分叉:`POST /session/{id}/fork`(`/btw` 与"从此处分叉")。带 `messageID` 时,新会话只含该消息之前的对话(与 OpenCode 一致),通过 Droid 的 rewind 截断,不改动工作区文件;点的是助手消息则保留它所在的整轮;不带 `messageID` 则复制整段对话
- 附件:图片(png/jpeg/gif/webp)、PDF、文本类文件直接交给 Droid;其他类型存到临时目录并把路径告诉模型。用户消息回显附件,重启后历史也能还原(图片的文件名 Droid 不保存,恢复后不显示)
- **V2.6 API**(Rune 2.6.6):Basic Auth、`/api/info`(含 `capabilities.persistentPty`)、location/config/project/provider/model/agent/command/skill/mcp/plugin 等 Bootstrap、会话 list/create/get/patch/delete、prompt/message/fork/compact/interrupt/agent/model/view/inbox、严格对齐 2.6.6 Schema 的序列化(ID 前缀 `ses`、`msg_`、`frm_`、`per_`、`pty`)、带单调 `durable.seq` 的 SSE 事件流、权限与表单桥接、Blob 上传下载、文件系统浏览/搜索/读写/监听、Git status/diff、Worktree 列表/创建/删除、上下文用量与 Factory 5h/周/月配额、持久化 PTY(REST + WebSocket,`input_protocol` 0/1)

## 已知缺口

- revert(撤销/重做)、share、文件 diff 为桩实现(diff 返回 501)。Droid 的 rewind 只能生成新会话、不能在原会话里"前进",需要回退时请用分叉(文件不会被还原)
- 计划批准里"在新会话中执行"的选项未提供
- `script_only` 下看不到脚本源码与 `console.log` 输出(需要给前端打补丁)
- 子智能体自己的工作过程(子会话)在界面里不可见,只能看到 `Task` 工具卡片和最后的汇报
- 附件只处理 v1 接口(OpenChamber 1.24.x);v2 `/prompt` 接口未处理附件
- 两端 `/btw` 会话各自隔离:Factory Droid / Factory App 自身的隐藏 `/btw` 会话(`~/.factory/sessions/btw/` 或带 `btw-fork` / `btwSource` 标记)会被适配器过滤,不会出现在 OpenChamber 侧边栏;OpenChamber 端创建的 `/btw` 走普通分叉并通过客户端元数据隐藏,在 Factory App 侧边栏仍会显示为普通会话(标题 `btw: ...`)
- 只在 OpenChamber 1.24.x 验证,未测 2.x
- V2.6 中超出 Droid 能力的端点确定性降级:revert → 501;远程机器 / 推送通知 / 自动化 / 云端产物 / 语音 / 媒体生成 / 浏览器隧道 → 空列表或 501;持久化 PTY handoff → `{ handoff: null }`;V1 迁移 → 已完成;feature flags → 空 map

## 测试

V1 的 smoke 测试需要真实的 `droid` 与 API key;V2.6 的契约测试基于官方 OpenAPI 文档,不需要 droid。

```bash
npm run smoke              # 33 项
npm run v2-smoke           # 44 项
npm run permission-smoke   # 14 项
npm run question-smoke     # 19 项:AskUser 与计划模式
npm run plugin-smoke       # 8 项:OpenChamber 风格的插件工具
npm run subagent-smoke     # 13 项:子智能体、后台命令、后台脚本的汇报回合、自定义 droid 的模型、AskUser 语言
npm run fork-smoke         # 17 项:从任意消息分叉
npm run steer-smoke        # 17 项:工作中途发消息
npm run typecheck

# 审批规则与能力映射(不需要 droid)
npx tsx contrib/shell-rules.test.ts
npx tsx contrib/permission-store.test.ts
npx tsx contrib/permission-granularity.test.ts
npx tsx contrib/capabilities.test.ts
npx tsx contrib/client-mcp.test.ts
npx tsx contrib/droid-map-mcp.test.ts

# V2.6 契约与集成测试(不需要 droid)
npm run v26-contract
npx tsx contrib/v26-track-a.test.ts   # Bootstrap + 会话路由
npx tsx contrib/v26-track-b.test.ts   # SSE 事件状态机
npx tsx contrib/v26-track-c.test.ts   # Permission + Form + Blob
npx tsx contrib/v26-track-d.test.ts   # FS + VCS + Worktree + Usage
npx tsx contrib/v26-track-e.test.ts   # PTY + WebSocket
npx tsx contrib/v26-e2e-smoke.ts      # 组装后的 2.6.6 服务端端到端
```

Windows 上 `v26-track-d` 要创建符号链接,没有开启开发者模式或管理员权限时会报 `EPERM`。

## 文档

- `docs/v2.6/README.md`:V2.6 升级规划与交接包
- `docs/v2.6/ARCHITECTURE.md`:总体架构、Rune 严格性约束、`src/v2/` 模块划分
- `docs/v2.6/API-CONTRACT.md`:逐端点映射手册
- `docs/v2.6/SSE-EVENTS.md`:`/api/event` 帧格式与状态机
- `docs/v2.6/RUNE-TESTING.md`:Rune 2.6.6 联调、抓包对比与验收清单
- `docs/v2.6/MAINTENANCE.md`、`docs/v2.6/TASKS-PARALLEL.md`:维护指南与并行任务编排
- `docs/v2.6/opencode-2.6.6-openapi.json`:官方 OpenAPI 3.1.0 规范(唯一事实来源)
- `docs/api-surface.md`、`docs/architecture.md`:V1 API 面与架构说明

## 许可

MIT
