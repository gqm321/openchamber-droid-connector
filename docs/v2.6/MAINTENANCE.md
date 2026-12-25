# 维护指南：OpenCode / Rune 2.6.6 适配器

> 适用对象：接手本仓库、需要升级 API 或排查 Rune Desktop 联调问题的新维护者。
> 本文只讲“怎么做、为什么、坑在哪”，接口逐字段约定以 OpenAPI 与
> [API-CONTRACT.md](./API-CONTRACT.md) 为准，不在此重复整份 API。

- **当前基线**：OpenCode / Rune Desktop **2.6.6**，文档基线日期 **2026-12-22**。
- **仓库**：`openchamber-droid-connector`（package.json），入口 `src/cli.ts`，V2 兼容层在 `src/v2/`。
- **运行形态**：Node ≥ 22 的 HTTP/SSE/WS 服务；`openchamber-droid serve --hostname H --port P [--directory D]`。

---

## 1. 权威资料优先级

冲突时按以下顺序采信（从高到低）：

1. **实际运行的官方 `opencode-cli 2.6.6` 行为**：`./squashfs-root/usr/share/opencode/opencode-cli serve`
   （本仓库解包产物；以真实请求/响应为准）。
2. **官方 OpenAPI 规范**：[opencode-2.6.6-openapi.json](./opencode-2.6.6-openapi.json)（`required` / `additionalProperties:false`
   是硬约束）。
3. **本项目契约与架构文档**：[API-CONTRACT.md](./API-CONTRACT.md)、[SSE-EVENTS.md](./SSE-EVENTS.md)、
   [ARCHITECTURE.md](./ARCHITECTURE.md)、[TASKS-PARALLEL.md](./TASKS-PARALLEL.md)、[RUNE-TESTING.md](./RUNE-TESTING.md)、
   [README.md](./README.md)。
4. **Rune Desktop 2.6.6 真机表现**（`./squashfs-root/AppRun`）：UI 实际发出的请求与渲染行为。

> 不要用“TypeScript 编译通过”或“Ajv 没报错”替代以上任何一条。

### 1.1 原始文档已知偏差

原始资料保持原样、不作篡改；以源码 + OpenAPI + 实测为准：

- [SSE-EVENTS.md](./SSE-EVENTS.md) 仍写 `durable.version` 固定为 1；当前源码与 OpenAPI 定义了五类
  version 2 事件（见 §3.3）。
- [RUNE-TESTING.md](./RUNE-TESTING.md) 的验收清单仍包含权限 “Always”；Rune Desktop 2.6.6 权限卡是否展示“始终允许”取决于
  `Permission.Request.save`（可保存模式）是否非空：`save` 为空时仅“允许一次/拒绝”，`save` 非空时 UI 可展示“始终允许”。
  本适配器现对 `bash`（`niubash___niu_exec`）按指令级规则下发 `save`，并在本地持久化审批规则（见 §3.9）。

发现新的偏差时：先在此登记，再决定是更新原始资料还是仅以本文件说明。

---

## 2. 运行架构与模块地图

### 2.1 总装

- `src/cli.ts`：参数解析（`serve`、`--hostname`、`--port`、`--directory`、`--version`），
  打印 `opencode server listening on <url>`（OpenChamber 依赖这一行做就绪探测）。
- `src/server.ts`：`AdapterServer`
  - 创建 `SessionManager`（真实 Droid 驱动）、`BlobStore`、`FormBridge`、`WorktreeManager`、`PtyManager`，以及**唯一的**
    `DurableSequencer`；
  - 创建 `V2EventTranslator`（v1 事件 → v2 帧），注入 `seq/releaseSeq/publicId`；
  - 创建 `V2Context` 并**按顺序**注册子路由：

    ```
    createBootstrapRoutes(ctx)
    createSessionRoutes(ctx)
    createInteractiveRoutes(ctx)
    createWorkspaceRoutes(ctx, { worktrees })
    createPtyRoutes(ctx)
    ctx.upgradeHandlers.push(createPtyUpgradeHandler(ctx))   // WebSocket
    createV2Router(ctx)
    ```

  - 同时服务 V1 路由（`/session`、`/event` 等）与 V2 路由（`/api/*`）；SSE 客户端按 flavor（v1/v2）区分。
    `server.connected` 首帧、`types` 过滤（`writeV2Frame`）与双源去重都在 `server.ts` 的 SSE 分支实现。
- `src/v2/router.ts`：V2 HTTP 分发壳。负责 Basic Auth、目录解析（`directoryOf`）、子路由顺序分发、
  标准错误体 `{"_tag","message"}`、WS upgrade 入口。
  `TRACK_PREFIXES` 中登记但未被任何 Track 认领的前缀返回确定的 **501 `NotImplementedError`**；
  其余未登记/未知路径返回 404 `NotFoundError`。新增路由前缀时同步维护该清单。

### 2.2 V2 模块地图（`src/v2/`）

| 模块 | 职责 |
|---|---|
| `router.ts` / `types.ts` | 分发、`V2Context`/`V2SubRouter`/`SessionManagerLike` 等接口 |
| `auth.ts` | HTTP Basic Auth + 单次 WS ticket（`x-opencode-ticket: 1`） |
| `events.ts` | 有状态的 v1→v2 SSE 翻译器（Track B） |
| `sequencer.ts` | `DurableSequencer`：每 aggregate 唯一 seq 来源 |
| `serializers.ts` | 严格 `toV2*` 序列化器（Session/Message/Model/Provider/Agent…） |
| `routes-bootstrap.ts` | `/api/info`、`/api/location`、`/api/project`、`/api/config`、`/api/agent`、`/api/provider`、`/api/model`、`/api/command`、`/api/integration`、`/api/mcp`、`/api/plugin`、`/api/experimental/*` 等 |
| `routes-session.ts` | 会话 CRUD/分页/搜索/归档、prompt、inbox、interrupt、agent、model、fork、compact、view、message、status |
| `routes-interactive.ts` | permission、form（AskUser/Plan 审批）、`/api/form`、experimental blob |
| `routes-workspace.ts` | FS、VCS、Worktree、context usage、Factory usage limits |
| `routes-pty.ts` | PTY REST（create/list/read/get/put/delete/snapshot/connect-token/handoff/shutdown） |
| `pty-manager.ts` / `pty-ws.ts` | 环形缓冲、快照、单控制者、`input_protocol` 帧协议；`pty-ws.ts` 导出 WS upgrade handler |
| `workspace-fs.ts` / `workspace-vcs.ts` / `worktree.ts` | 工作区文件、git、worktree 实现 |
| `forms.ts` / `blobs.ts` / `usage.ts` | 表单桥、附件 Blob 存储、上下文/配额计算 |
| `capabilities.ts` | Skills/MCP 适配（会话态查询 + 冷启动降级） |

### 2.3 V1 核心层

- `src/sessions.ts`：`SessionManager`，一个 OpenCode 会话对应一个 Droid 会话（`@factory/droid-sdk` 子进程）；
  负责 turn 生命周期、steer/queue、权限与问题桥、压缩、usage、reasoning 归因。
- `src/daemon.ts`：Droid daemon 连接与认证；建会话请求在这里补上工具执行模式（见 §3.11）。
- `src/session-store.ts`：`sessions.json` 注册表（metadata、aliases、publicId、pending 投递）
  与 Droid JSONL/settings 解析。
- `src/droid-map.ts`：Droid 消息/工具/历史 → OpenCode 结构；`parseDroidSessionFile` 是重启后历史的唯一来源。
- `src/shell-rules.ts`：bash 复合命令拆分/模式推导/规则匹配（`matchesSavedCommand` 仅在全部子命令被规则覆盖时放行；通配规则只对白名单命令生效，见 §3.9）。
- `src/permission-store.ts`：本地权限规则库（`permissions-saved.json`，项目作用域 + `global`）。
- `src/v2.ts`：**旧的** v2 翻译层（与 openchamber-mcode 的共享历史），新功能一律进 `src/v2/`；
  只有在维护旧 OpenChamber 2.0.4 兼容时才动它，并注意文件头的 mcode 同步说明。
- `dist/`：`npm run build` 的产物。`package.json` 的 bin 直接指向 `dist/cli.js`；而 `bin/opencode-droid`
  wrapper 在 `src` 比 `dist` 新（或没有构建）时会回退到 `tsx src/cli.ts`，避免 pull 后运行旧代码。
  发布与 GUI 联调仍建议先 `npm run build` 再重启服务，确保运行的就是验证过的产物。

---

## 3. 关键不变量与易踩坑

### 3.1 会话 ID：公开 `ses_…` ↔ 内部 ID ↔ alias

- Droid 会话在适配器内有一个内部 OpenCode ID；Rune 可能用**自己生成的** ID 创建会话
  （`POST /api/session` body `id`）。两者必须对外统一。
- 持久化：`SessionStore`（`~/.config/openchamber-droid-connector/sessions.json`，或 `OCDROID_STATE_DIR`）
  保存 `aliases[]`、`publicId`、`pending[]`；重启后 `resolveAlias()` 仍能解析旧标签页的 ID。
- **canonical publicId**：会话创建时的第一个 client alias 会成为该会话的 canonical `publicId`；
  之后再带其他 alias 请求，响应回显的是 canonical publicId，**不一定逐字等于本次请求的 alias**。
  这是契约允许的映射，不是 bug；排查时用 `resolveAlias` 的结果对照，不要以“回显 != 请求”直接判错。
- `requireSession()` 已封装 `resolveAlias`（先内存 alias、再持久化 alias、再 legacy/normalized 形式），
  Track 路由应复用它或同样的解析，而不是直接 `ctx.sessions.get(rawId)`。
- **不变量**：任何对外 JSON/SSE 帧中的 `sessionID`、`aggregateID`、`form.sessionID`、`permission.sessionID`、
  context usage 回显，都必须是**公开 ID**。内部 ID 只用于 `SessionManager` 查找。
- 踩坑：只改 REST 不改 SSE（或反之）会导致 Rune 收不到状态帧、流式文本不显示、Interrupt 出现
  “服务器未确认停止”。新增路由时若直接 `ctx.sessions.get(rawId)`，务必先 `resolveAlias`。

### 3.2 鉴权

- HTTP：Basic Auth，用户名固定 `opencode`，适配器密码来自 `OPENCODE_SERVER_PASSWORD`
  （官方 CLI 还接受 `OPENCODE_PASSWORD` 且优先，见 §7.2）。
- WS（PTY connect）：REST 先签发**单次** ticket（带 `x-opencode-ticket: 1` 头），WS 升级时携带 `?ticket=`；
  ticket 有 TTL、按 PTY 隔离、消费即失效，重放必须 403。
- 启动测试服务时，`env -u OPENCODE_PASSWORD` **只用于官方 CLI 对照**（官方 CLI 优先读 `OPENCODE_PASSWORD`）；
  适配器本身只读 `OPENCODE_SERVER_PASSWORD`，不会被该变量影响。

### 3.3 Durable seq

- **唯一来源**：`DurableSequencer`（`src/v2/sequencer.ts`），同时注入 translator 和 `ctx.durableSeq`。
  路由直接发的帧与 translator 发的帧必须共享同一计数器，否则同一 aggregate 会出现重复 seq。
- `next()` 每 aggregate 从 1 严格递增，**`session.idle` 不重置**；`release()` 只在 `session.deleted` 的最后一帧之后调用。
- `durable.version` 默认 1；**version 2 的五个例外**（`V2_DURABLE_VERSION_2_EVENT_TYPES`）：
  `session.deleted`、`session.forked`、`session.tool.success`、`session.tool.failed`、`session.instructions.updated`。
- `aggregateID` 必须与对外 `sessionID` 一致（公开 ID）。
- 双源去重：同一逻辑事件可能来自 translator 与路由直发，`server.ts` 的 `writeV2Frame` 有跨源重复保护；
  但 `dedupeV2Key()` 只覆盖它显式列出的类型，**默认类型不去重**。新增双源事件必须同步扩展 `dedupeV2Key()`，
  否则同一事件会各发一份。

### 3.4 SSE 连接

- 首帧必须是 `server.connected`（`data.stream` 为新 UUID）。
- `types` 查询参数由 `parseTypesParam` 解析；过滤发生在 translator 状态推进之后、写入之前。
- 不要把 `session.idle` 当作 Rune 的唯一完成信号：Rune 2.6.6 二进制中不引用该字符串，
  完成/中断依赖 message/status/outcome 帧组合（这也是公开 ID 必须一致的原因）。

### 3.5 Inbox 的真实语义

- `POST /prompt { resume:false }`：消息进入 **pending inbox**，**不启动 agent**；payload（文本、附件、model/variant/agent）
  持久化在注册表 `pending` 中，重启后仍可见。下一次运行开始时 `flushPending()` 只做两件事：把消息
  `queueMessage` 给 Droid、把条目转入运行时 steer 队列。`session.inbox.delivered` 不是这里发的，
  而是由 `routes-session.ts` 的 `inboxFor()` 对账发现条目已脱离 pending 后发出；后续 `GET /inbox`、
  `POST /interrupt`、synthetic inbox 创建或新 prompt 落入 queued 分支等任意一次对账都可能触发。
  投递失败会回退到 pending 并在下次重试，因此“恰好一次”指**成功交付**语义，不是失败也绝不重试。
- `resume` 字段：prompt body 中 `resume` 省略或为 `null` 都表示“正常发送”（只有显式 `false` 才停放），
  其他类型 400；interrupt 的 query 参数则只接受 `true`/`false`，其他值 400。
- `POST /interrupt?resume=true`：中断后继续 pending steer。Droid 在 abort 时会丢弃自己的队列，
  因此适配器保留可重放副本并在中断后重新 `queueMessage`；重放失败的条目转回 pending，下次运行交付。
- 默认 / `resume=false`：取消 pending steer，逐项发 `session.inbox.cancelled`。
- `DELETE /inbox/{id}`：同时取消运行时 steer 与 parked 消息。
- 踩坑：不要只发事件不做数据状态；`GET /inbox` 必须为空当且仅当消息已被 Droid 取走或取消。

### 3.6 reasoning token

- 上游**没有**逐次调用的 reasoning token：`lastCallTokenUsage` 只有 input/cacheRead/output。
- 可用来源：`session_token_usage_changed.tokenUsage.thinkingTokens`（会话聚合）与
  JSONL `agent_turn_figures.figures.tokenUsage.thinkingTokens`（每轮）。
- 适配器做法：实时按聚合增量归因到当前 turn；历史由 `agent_turn_figures` + `agent_turn_outcome.answerMessageId`
  归因到对应 assistant 记录（重启一致）。
- **禁止**按字符数伪造 reasoning token。

### 3.7 Droid 运行通知

- Droid 会把模型切换等通知写成 `role:user` 的消息，带 `systemNotice:true`（`visibility:user_only`）。
  `parseDroidSessionFile` 必须跳过它们，否则历史里会多出“用户消息”。
- 同类过滤：`context-*`、`__internal__` id 与 `<system-reminder>` 文本块。

### 3.8 严格序列化与错误体

- 所有成功响应必须通过 `toV2*` 生成并满足 OpenAPI 的 `required`/`additionalProperties:false`；
  不要直接把内部对象 `sendJson` 出去。
- 错误统一 `{"_tag": "...", "message": "..."}`（见 API-CONTRACT §0.1），不要泄漏堆栈或内部字段。

### 3.9 niubash 指令级权限、输出映射与 Skills/MCP 同步

- **`niu_exec` → `bash` 映射与输出解包**（`src/droid-map.ts`）：
  - `niubash___niu_exec` / `niubash__niu_exec` / `mcp:niubash/niu_exec` 统一映射为 OpenCode `bash` 工具（保留 `command`/`description`/`title`）；`niubash___niu_job_status` 等其他 MCP 工具保持原样。
  - `formatToolOutput(...)` 将 `niu_exec` 的 JSON 输出解包为可读文本：前台模式取 `output`，按需追加 `[exit N]`/`[timed out]`/`[truncated <outputFile>]`；后台模式无 `output` 时生成简洁 job 摘要。`parseDroidSessionFile()` 历史回放与实时 `onToolResult` 均走同一解包路径。
  - `Skill` 工具映射为 `tool: "skill"`，并在 metadata/input 中保留 `name`（来自 `skill`/`name`）。
- **指令级审批规则（`permissions-saved.json`）**：
  - `src/permission-store.ts`（`PermissionStore`）将规则持久化到 `OCDROID_STATE_DIR/permissions-saved.json`（默认 `~/.config/openchamber-droid-connector/`），规则形状严格为 `PermissionSaved.Info`（`id/projectID/action/resource/time`）。
  - `src/sessions.ts` 对 niubash 命令（直调与 `Script` 嵌套 `details.calls[]`）做命令拆分/模式推导（`src/shell-rules.ts`）。命中已保存 `bash` 规则时自动 `ProceedOnce`（不弹窗）；否则弹审批并下发 `save`（指令级模式，如 `git status *`）。用户选择“始终允许”时仅写本地规则并向 Droid 回复 `ProceedOnce`（不发送 `ProceedAlwaysTools`，避免 Droid 侧粒度漂移）。
  - 只有普通 MCP 审批适用规则：直调的 `confirmationType` 为 `mcp_tool`，或 `Script` 的全部嵌套调用为 `mcp_tool` 且没有 `alwaysAsk`。沙箱/Droid Shield 违规请求即使命令相同也必须弹窗，且不下发 `save`。
  - **通配符是白名单**（`src/shell-rules.ts`）：只有 `WILDCARD_COMMANDS`、`WILDCARD_SUBCOMMANDS`、只读 `gh` 子命令、`command -v`、`uniq`（仅选项参数）以及不带写文件/执行程序选项的 `find`/`fd`/`rg`/`sort`/`tree`/`printf` 能被记成 `xxx *`。其他命令（解释器、包装命令、shell 关键字、环境变量前缀、未知工具）只记住并匹配原文；以 ` *` 结尾的原文不下发 `save`。`WILDCARD_COMMANDS` 之外的命令只要参数里有 `$`、`{` 或未加引号的 `*`/`?`/`[`，也按原文处理：名为 `-delete` 的文件能让 `find . -del*` 变成 `find . -delete`。匹配时同样按此判断，所以旧版本存下的宽规则自动失效。扩充白名单前先确认该命令的任何参数都不能写任意文件或执行程序（`npm test`、`cargo build`、`dotnet build` 这类本来就运行项目代码，属于有意放行）。
  - 词法分析遇到无法可靠处理的写法（替换、heredoc、`$'...'`、复杂 `${...}`、单独的 CR 等）按 ambiguous 处理：不自动放行、不下发 `save`。它只是对 Niubash 解析器的近似，不是安全边界；已知分歧是续行后的注释里的引号。规则匹配不看 `niu_exec` 的 `cwd`，也不跟踪 `cd`：`cd other && git status` 会按两条规则分别放行，而目标仓库的 git 配置（如 `core.fsmonitor`）可以执行程序。
  - 非 shell MCP 工具的“始终允许”按 Droid 实际提供的 outcome 选择（`ProceedAlways` → `ProceedAlwaysTools` → `ProceedAlwaysServer` → 回退 `ProceedOnce`）。
- **Skills/MCP 实时同步与冷启动降级**（`src/v2/capabilities.ts` + `src/server.ts`）：
  - 有会话时通过 Droid daemon `skills.list` / `mcp.listServers` 查询；无会话或查询失败时降级：Skills 扫描 `.factory/skills/*/SKILL.md`（项目 > 全局 > 插件，按 name 去重），MCP 从 `mcp.getConfig()` 映射。
  - `/api/experimental/mcp/:server/(connect|disconnect)` 通过 `mcp.toggleServer` 切换并推送 `mcp.status.changed`；会话就绪时 best-effort 触发 `skill.updated` / `mcp.status.changed` 通知。

### 3.10 OpenCode Desktop（Rune）`client-mcp` 桥接

- **路由与鉴权**（`src/v2/routes-client-mcp.ts` + `src/v2/router.ts`）：
  - `POST /api/experimental/client-mcp/token?name=...&location[directory]=...`：要求 `x-opencode-ticket: 1`（否则 403），`name` 需匹配 `/^[a-zA-Z0-9_-]+$/`（否则 400），签发 60s 单次票据，scope 绑定 `(normalizedDirectory, name)`。
  - `GET /api/experimental/client-mcp?name=...&location[directory]=...&ticket=...`（WS 升级）：支持单次票据或 Basic Auth；普通 HTTP GET 返回 400。
  - 环境变量 `OCDROID_CLIENT_MCP=0` 可关闭该桥接（token/upgrade 返回 501）。
- **桥接与会话隔离**（`src/v2/client-mcp.ts` + `src/sessions.ts` + `src/server.ts`）：
  - 不使用 `daemon.mcp.addServer` / `removeServer`（会写入持久化用户 `mcp.json`），改为每会话注册一个本机回环 Streamable HTTP MCP 端点（`http://127.0.0.1:<port>/mcp/<token>`，server 名 `opencode_desktop`，`oauth: false`）。
  - 透传 Rune 原始 JSON Schema `inputSchema` 与 `CallToolResult`（保留 `image` 等内容块）；仅在 Rune 未显式指定 `readOnlyHint` 时为 `browser_tabs` / `browser_snapshot` / `browser_screenshot` / `browser_files` / `browser_file` 默认补 `readOnlyHint: true`。
  - 每次 `tools/call` 自动注入 `_meta["ai.opencode/sessionID"]`（懒解析为 canonical `publicId`，保证与 REST/SSE 一致）。
  - 连接/断开/收到 Rune `notifications/tools/list_changed` 时刷新缓存，向 HTTP MCP SSE 流推送 `notifications/tools/list_changed`，并广播 `mcp.status.changed`。
  - `src/droid-map.ts` 将 `opencode_desktop___<tool>` 解包为 `<tool>` 并为 `browser_*` 生成可读标题。
- **实测与待验证项**：已真机验证 Rune 桌面端连接后浏览器工具与动态 `notifications/tools/list_changed` 可在 Droid 会话内生效（实测目录中除 `browser_*` 外还会按 Rune 端状态暴露 `knobs_*`、`settings_*`、`open_file`、`open_diff`、`open_terminal` 等，且 `browser_file`/`browser_files` 会动态上下线）。`browser_open` 在隔离/远端场景下是否依赖 `/api/experimental/browser/tunnel` 仍待单独验证。

### 3.11 工具执行模式与审批钩子

- **问题**：`@factory/droid-sdk` 0.12.0 的 `createSession` 与 `updateSettings` 都会丢掉 `toolExecutionMode`，Droid 又只在创建会话时读取它（settings 文件里的同名键无效）。不补这个字段，执行模式由模型默认值决定，有的模型默认走 `Script`。
- **做法**：`src/daemon.ts` 的 `applyToolExecutionMode()` 包装 SDK 内部的 `daemon.sessions.controller.initializeSession`，在请求里补上 `direct_only`，`OCDROID_TOOL_MODE=script_only` 时补 `script_only`。
- **升级 droid-sdk 时**：这是非公开接口。启动日志出现 `cannot set the tool execution mode` 说明接口已变；新建一个会话确认工具仍是直接调用。SDK 公开支持该字段后删掉包装。
- **已有会话**：模式随会话固定，切换 `OCDROID_TOOL_MODE` 只影响新会话。
- **审批钩子**：`script_only` 下 Droid 先就整个 `Script` 请求权限，`PreToolUse` 钩子之后才看到内部调用，所以钩子无法预先放行。需要钩子生效时保持 `direct_only`。

---

## 4. 各子系统维护要点

### 4.1 Session / Bootstrap

- `GET /api/session` 的分页游标（cursor）、`parentID=null`、`archived`、`order`、`search`、`directory` 都要实现。
- `POST /api/session` 支持客户端 `id`（幂等：已存在则原样返回）、`location.directory`、`parentID`、`fork`、`agent`、`model`。
- `Session.Info` 的必填字段严格：`id, projectID, cost, tokens, time, location`；可选 `agent/model/outcome/metadata/permissions/fork/revert/title/subpath`。
- Bootstrap 的 `/api/project` 由 `SessionManager.listAll()` 的目录派生；`sandboxes` 来自 Worktree 列表。

### 4.2 Permission / Form / Blob

- Permission 卡由 Droid 的权限请求驱动；`POST /api/session/{id}/permission` 也允许客户端自建（`ApiPermissionRegistry`）。
- 回复 decision 支持 `once | always | reject`；Rune 2.6.6 的 UI 目前只展示“允许一次/拒绝”。
- Form：`GET/POST /api/session/{id}/form`、`GET/DELETE /{formID}`、`POST /{formID}/reply`。
  `Plan approval` 与 `AskUser` 都走这里；`q_0` 等 key 由表单字段决定。
- Blob：`POST /api/experimental/blob` 存附件。`resolveAttachments` 支持 `data:`、工作区内的 `file:`、
  `blob:`/blob id，并转成 Droid 可接受的附件；遇到 `media:` URI 会明确返回 **400 `InvalidRequestError`**，
  历史消息中的此类附件需重新以 data/file/blob 附加。
- `GET /api/experimental/media/{hash}` 尚未实现；该前缀也未登记在 `TRACK_PREFIXES`，当前实际返回
  **404 `NotFoundError`**（不是 501）。Rune 常规 data/file/blob 附件路径不受影响。

### 4.3 FS / VCS / Worktree / Usage

- FS 所有路径都必须相对 `location.directory` 做越界检查（`../` 逃逸 → 403）。`location` 本身是工作区声明，不是逃逸。
- `GET /api/vcs` 返回 `{provider, branch:{current,default}}`；`GET /api/vcs/diff?mode=working|staged|branch|committed`
  返回 `{file, patch, additions, deletions, status}`（`branch` 用三点、`committed` 用两点区间）。
- Worktree：`WorktreeManager` 按 `projectID` 缓存；create/remove/refresh 后必须失效缓存并发 `worktree.updated`。
  删除后若仍有会话引用该目录，`/api/project` 会继续显示它（项目由会话派生，属设计）；Rune 选择器可能缓存当前工作区，重载后消失。
- Context usage：`GET /api/experimental/session/{id}/context/usage`，必须解析公开 ID 并**回显请求的 ID**。
  压缩后 summary 消息的 tokens 优先取 `getContextStats().used`，否则回退到 `compaction_state.summaryTokens`
  （上游摘要 token 的回退估算，`source` 标为 estimated）。
- Factory limits：`GET /api/experimental/usage/limits` → workspace + `go.rolling/weekly/monthly`（percent/limited/resetsAt），有 60 秒缓存。

### 4.4 PTY（REST + WS）

逐帧权威定义见 [API-CONTRACT.md](./API-CONTRACT.md) §5.2；以下是维护要点。

- **环形缓冲**：每个 PTY 保留 2 MiB 原始 stdout，按**全局单调字节偏移**记录。客户端重连时带
  `cursor=<上次看到的偏移>`，可无缺口续传；`truncated=true` 表示游标早于保留区头部（有字节已被淘汰）。
- **连接流程**：REST `POST .../connect-token`（需 `x-opencode-ticket: 1` 头）签发 **60 秒单次** ticket；
  WS 升级 query 带 `ticket`、`cursor`、`attachment_id`、`role`、`takeover`、`input_protocol`。
  握手成功后依次发送：`attached`（文本，含 info/role/generation/replay 元数据）→（若存在历史字节，
  再发一帧二进制 replay）→ `replay_complete`（文本，带 endOffset），之后是实时事件；随后每 **20 秒**发
  `keepalive` 文本帧。
- **控制者模型**：一个连接是 controller，其余为观察者。`takeover=true|1` 可抢占 controller；
  未抢占又与现有 controller 冲突时，握手后以 **4409** 关闭（reason `controller already attached`）；
  PTY 不存在/已回收则以 **4404** 关闭（reason `terminal unavailable`）。
- **输入协议**：`input_protocol=1`（Rune 默认）时，客户端二进制帧是 **5 字节大端头**：
  `kind(1 字节) + cols(2 字节) + rows(2 字节)`，头之后是（kind=1 时的）待写入数据；
  `cols>0 && rows>0` 才触发 resize；不足 5 字节的帧被忽略。
  `input_protocol=0` 时，帧内容原样写入终端。
- **resize**：通过上述头字段发送，服务端调整终端并持久化 checkpoint（generation 递增）。
- **关闭回收**：普通 WS 断线不能杀 shell，必须允许带 cursor 重连；关闭终端标签、DELETE PTY 或 shutdown
  才通过 node-pty 回收对应进程，不能只断开 WS。

---

## 5. API 升级标准流程

以从 2.6.6 升级到新版 OpenCode 为例：

1. **保留旧规范**：把新 OpenAPI 存为 `docs/v2.6/opencode-<new>-openapi.json`，不要覆盖 2.6.6。
2. **结构化 diff**：用脚本比较 `paths` 与 `components.schemas`（新增/删除/参数变化/required/additionalProperties/enum）。
   仓库暂无内置 diff 脚本，可用 `jq` 或临时 Node 脚本比较 keys 与上述字段。
   [API-CONTRACT.md](./API-CONTRACT.md) 记录 2.6.6 基线，同时更新本文 §1 的权威资料链接与基线日期。
3. **归类变更**：属于哪个 Track（Bootstrap/Session/Interactive/Workspace/PTY）、是否影响 SSE 事件或 durable version。
4. **先类型后实现**：
   - `src/v2/types.ts` 的 `V2*` 接口；
   - `src/v2/serializers.ts` 的 `toV2*`；
   - 对应 `routes-*.ts`；
   - 若涉及 SSE：`src/v2/events.ts` 的事件接口与 translator。
5. **同步版本**（三处默认值都要核对）：
   - `/api/info` 的 version：`OCDROID_V2_VERSION`（默认 `2.6.6`）；
   - CLI `--version`：`OCDROID_CLI_VERSION`（默认 `2.6.6`）；
   - SSE 事件版本：`src/v2/events.ts` 的 `V2_EVENT_VERSION`（默认 `2.6.6`）。
6. **补正负契约测试**：每个新字段/新接口至少一个合法样例 + 一个非法样例（缺字段、多字段、错误 enum），
   用 `v26-contract-harness.ts` 的 `assertMatchesSchema` / `assertDoesNotMatchSchema`。
   修改**必填字段**时，集中检查所有生产者（routes/serializers/events/forms/permissions/PTY）与所有测试夹具，
   一次同步，避免只改一处。
7. **让测试真正加载新规范**：harness 默认读 `../docs/v2.6/opencode-2.6.6-openapi.json`，
   并以自身的 `import.meta.url`（`contrib/`）解析 `OCDROID_OPENAPI_PATH`，所以应始终传**绝对路径**：

   ```bash
   export OCDROID_OPENAPI_PATH="$PWD/docs/v2.6/opencode-<new>-openapi.json"
   npm run v26-contract
   npx tsx contrib/v26-track-a.test.ts
   # Track B/C/D/E 同样在该环境变量下执行
   ```

   `v26-contract` 与 Track A–E 共用 `v26-contract-harness.ts`，都会读取该变量；`v26-e2e-smoke`
   不走此 harness，需单独维护其集成断言。完成新版验收后取消该环境变量，避免后续默认测试误用新规范。
8. **跑全矩阵**（见 §6）。
9. **Rune 真机对照**：按 [RUNE-TESTING.md](./RUNE-TESTING.md) 启动，必要时用官方 CLI 在**不同端口**对照（§7.2）。

**禁止**：
- 只改 TypeScript 类型或只让 Ajv 通过；
- 放宽 `additionalProperties:false`、把 required 改成可选、跳过/删除失败测试；
- 在序列化器里塞内部字段（如 `callID`、`tool`）后指望 UI 兼容。

**旧 `src/v2.ts` 兼容边界**：它服务 OpenChamber 2.0.4 时代的 v2 翻译；新 API 一律在 `src/v2/` 实现。
除非明确要维持旧版 Web UI 兼容，否则不要动它；要动时先读文件头的 mcode 同步说明。

---

## 6. 常用命令

```bash
# 构建与类型
npm run typecheck
npm run build

# 契约与分轨测试（不需要真实 Droid）
npm run v26-contract
npx tsx contrib/v26-track-a.test.ts
npx tsx contrib/v26-track-b.test.ts
npx tsx contrib/v26-track-c.test.ts
npx tsx contrib/v26-track-d.test.ts
npx tsx contrib/v26-track-e.test.ts
npx tsx contrib/v26-e2e-smoke.ts

# V1 / V2 smoke（多数需要真实 Droid：在命令内从文件读取密钥，绝不打印）
KEY_FILE="${OCDROID_KEY_FILE:-$HOME/.config/openchamber-droid-connector/api-key}"
[ -r "$KEY_FILE" ] || { echo "Factory API key not readable: $KEY_FILE" >&2; exit 1; }
FACTORY_API_KEY="$(cat "$KEY_FILE")" npm run smoke
FACTORY_API_KEY="$(cat "$KEY_FILE")" npm run v2-smoke
FACTORY_API_KEY="$(cat "$KEY_FILE")" npm run steer-smoke
FACTORY_API_KEY="$(cat "$KEY_FILE")" npm run permission-smoke
FACTORY_API_KEY="$(cat "$KEY_FILE")" npm run question-smoke
FACTORY_API_KEY="$(cat "$KEY_FILE")" npm run fork-smoke
FACTORY_API_KEY="$(cat "$KEY_FILE")" npm run plugin-smoke
FACTORY_API_KEY="$(cat "$KEY_FILE")" npm run subagent-smoke
```

2026-12-22 基线（仅用于记录变化，不要求永远相等）：Phase0 81、Track A 304、B 273、C 161、D 91、E 85、
e2e 73、steer 17、permission 14。真实 Droid 测试受配额影响（可能触发模型切换通知）。

---

## 7. 调试

### 7.1 适配器日志

```bash
OCDROID_DEBUG=1 \
OCDROID_DEBUG_LOG=/tmp/opencode/oc-rune-droid-http.log \
OCDROID_DEBUG_BODY=1 \
OPENCODE_SERVER_PASSWORD=dev-local-password \
./bin/opencode-droid serve --hostname 127.0.0.1 --port 4096
```

（§7.2 的 curl 使用同一密码 `dev-local-password`。）

- `OCDROID_DEBUG_LOG`：HTTP 请求/状态码（含耗时）。
- `OCDROID_DEBUG_BODY`：请求体（可能含用户内容，注意隐私）。
- `OCDROID_DEBUG_NOTIFICATIONS=<file>`：每条原始 Droid 通知 + turn 状态（token usage 不打印）。

### 7.2 与官方 CLI 对照

```bash
XDG_CONFIG_HOME=/tmp/ref/c XDG_DATA_HOME=/tmp/ref/d XDG_STATE_HOME=/tmp/ref/s \
OPENCODE_SERVER_PASSWORD=ref \
env -u OPENCODE_PASSWORD ./squashfs-root/usr/share/opencode/opencode-cli serve --hostname 127.0.0.1 --port 14099

curl -sS -u opencode:ref http://127.0.0.1:14099/api/session | jq .
curl -sS -u opencode:dev-local-password http://127.0.0.1:4096/api/session | jq .
```

必须 `env -u OPENCODE_PASSWORD`：官方 CLI 优先读 `OPENCODE_PASSWORD`，否则你设的密码会被外部环境覆盖。

### 7.3 定位顺序（公开 ID 问题）

以下 URL 中的 `<id>`、`…` 均为**替换示例**，请填入实际的会话 ID 与地址。

1. 从 Rune 发出的 URL 找到它使用的**会话 ID**（公开 ID）。
2. `GET /api/session/<id>` 记录 `data.id`；若请求的是 alias，以 canonical publicId 为准（见 §3.1），
   不要仅凭回显与请求 alias 不同就判错。
3. 在同一会话上 `GET /inbox`、`/form`、`/permission`、`/context/usage`：都应 200 且回显同一 ID。
   回显的可能是 canonical publicId（见 §3.1），不一定逐字等于本次请求的 alias，先用 `resolveAlias` 对照再判定。
4. 抓 `/api/event` SSE（`curl -sN -u … http://127.0.0.1:4096/api/event`）对照帧里的 `data.sessionID` 与 `durable.aggregateID`。
5. 最后才看 UI。

**离线反序列化排查**：把可疑响应体存成文件，直接用官方 schema 校验，不经过 UI：

```bash
# Session.Info 对应响应中的 .data，而不是整个 { data: ... } 信封
curl -sS -u opencode:dev-local-password \
  "http://127.0.0.1:4096/api/session/<id>" | jq '.data' > /tmp/body.json
cat > /tmp/check.ts <<'EOF'
import { readFileSync } from "node:fs";
import { assertMatchesSchema } from "/ABS/PATH/TO/REPO/contrib/v26-contract-harness.ts";
const [schema, file] = process.argv.slice(2);
assertMatchesSchema(schema!, JSON.parse(readFileSync(file!, "utf8")));
console.log("schema ok");
EOF
npx tsx /tmp/check.ts Session.Info /tmp/body.json
```

把 `/ABS/PATH/TO/REPO` 换成仓库实际路径；`assertDoesNotMatchSchema` 可用于验证“多余字段必须被拒绝”。

### 7.4 常见故障表

| 症状 | 首查 | 常见原因 |
|---|---|---|
| Rune 流式文本不显示、停止后 toast“服务器未确认停止” | SSE 帧的 `sessionID` 是否等于 REST 公开 ID | translator 未做公开 ID 映射；interrupt 响应 `interrupted:false` 但 UI 仍在等 idle |
| 同一会话出现重复 seq | translator 与路由是否共用 `DurableSequencer` | 各自维护计数器；aggregateID 使用了内部 ID |
| 历史里多出 user 消息 | 原始 JSONL 记录的 `message.systemNotice` | 未过滤 Droid 运行通知 |
| Inbox 永远非空 / 待发送不消失 | `pendingDeliveries` 与 `steeredItems` 是否还有该 ID | 路由级条目未做 delivered 生命周期；已送达未移除 |
| compact 后上下文环为 0 | summary 消息 `tokens.input` | `getContextStats().used=0` 且无 `summaryTokens` 回退 |
| PTY 重连丢输出 | 客户端 `cursor` 与环形缓冲 `startOffset` | 游标早于保留区（`truncated`）；未按全局偏移续传 |
| 权限/表单卡不显示 | `/permission`、`/form` 返回的 `sessionID` | payload 用内部 ID；AT-SPI 对 Electron 弹层不可见（先查数据再查 UI） |
| 从 Rune 点链接打开的 Edge/浏览器是“新配置” | 启动 Rune 的环境是否重定向了 `XDG_CONFIG_HOME` | 隔离环境被浏览器继承；改用 `RUNE_DIRS_ROOT` 隔离 Rune 自身，保留用户的 XDG 环境 |
| WS 403 | ticket 是否单次、是否过期、是否带 `x-opencode-ticket:1` | ticket 重放/跨 PTY；密码被环境覆盖 |

### 7.5 GUI 调试（deskwright）

Linux GNOME (Wayland) 用 deskwright MCP：默认隔离 headless 桌面；**语义控件优先**，AT-SPI 穷尽后才允许有限截图/坐标点击。
启动 Rune 时可写一个 wrapper 脚本导出 `OPENCODE_NO_LOCAL_SERVER=1`、`OPENCODE_SERVER_URL`、`OPENCODE_SERVER_PASSWORD`
与隔离用的 `RUNE_DIRS_ROOT`，再用 `launch_app` 以 argv 启动。**不要用 `XDG_*_HOME` 做隔离**：Rune 打开外部链接或
调用外部程序时，子进程会继承环境，被重定向的 `XDG_CONFIG_HOME` 会让 Edge 等浏览器以全新 profile 启动
（见 §7.4 故障表）。详见 [RUNE-TESTING.md](./RUNE-TESTING.md) 与 deskwright 技能。

---

## 8. 已知限制与技术债

区分责任方：**适配器**（本仓库可修）、**上游**（Droid/Factory SDK）、**客户端**（Rune UI）。

| 项 | 责任方 | 说明 |
|---|---|---|
| `resume=true` 时 compaction/move 的继续 | 适配器 | 未实现；当前只继续 steer 输入 |
| steer 与 queue 共用 Droid 队列 | 上游/适配器 | 两者都以 EndOfTurn 投放；delivery 区分只在路由 inbox |
| reasoning token 粒度 | 上游 | 只有会话聚合/每轮 figures，无逐次调用；已映射，不再细化 |
| 中断的 assistant `finish` 仍为 `stop` | 上游 | OpenAPI finish 枚举不含 interrupted；用 `session.execution.interrupted` + idle 表达 |
| Plan 批准后选择器仍显示 Plan | 客户端 | Droid 已退出 spec，后续 prompt 直接执行（已实测）；显示状态陈旧 |
| pending 附件写入注册表 JSON | 适配器 | 大图片会增大 `sessions.json`；可考虑后续改为引用 Blob |
| `/api/experimental/automation` 返回 501 | 适配器 | 该能力未实现，Rune“自动化”页受限 |
| media URI 与端点 | 适配器 | `media:` URI 请求返回 400；`GET /api/experimental/media/{hash}` 未实现且未登记前缀，返回 404；常规 data/file/blob 不受影响 |
| Electron 弹层不进 AT-SPI | 客户端 | 模型/智能体选择器需一次坐标点击打开，之后可语义操作 |
| 官方 CLI `OPENCODE_PASSWORD` 优先 | 上游 | 启动对照服务时务必 unset |

---

## 9. 发布前 Checklist

- [ ] `npm run typecheck` 与 `npm run build` 通过
- [ ] `npm run v26-contract` 通过
- [ ] Track A–E 全通过（记录计数）
- [ ] `v26-e2e-smoke` 通过
- [ ] 受影响的真实 Droid smoke（smoke / v2-smoke / steer / permission / question / fork / plugin / subagent）至少各跑一次
- [ ] 公开 ID 不变量：REST 回显、SSE `sessionID`、`durable.aggregateID`、form/permission payload 一致
- [ ] 新增/变更接口同时有正、负契约样例，无跳过的 Schema 校验
- [ ] Rune 真机：连接、会话、流式、工具卡、停止、Inbox、表单、文件/Git、PTY 至少各验一项
- [ ] 未覆盖原始规范资料；未提交秘密与测试数据；本文件与 API-CONTRACT 基线已同步，SSE-EVENTS/RUNE-TESTING 的已知偏差已按 §1.1 登记

### 最小新增 endpoint 示例（伪代码）

目标：`GET /api/session/{id}/widget`（示例，勿照抄路径）。

```
1. OpenAPI：确认 path、参数、响应 schema（required/additionalProperties）。
2. src/v2/types.ts：
   export interface V2Widget { id: string; sessionID: string; createdAt: number }
   SessionManagerLike 增加 widget(sessionId: string): V2Widget | undefined
3. src/v2/serializers.ts：
   export function toV2Widget(...): V2Widget  // 只输出 schema 允许的字段
4. src/v2/routes-session.ts：
   if (subpath === "/widget" && M === "GET") {
     const resolved = requireSession(res, rawSessionId);   // 自动处理 alias
     if (!resolved) return true;
     // 能力未配置 → 501；只有资源不存在才 404。不要用 ?. 把两者混成一个 undefined。
     if (typeof ctx.sessions.widget !== "function") {
       ctx.sendError(res, 501, "NotImplementedError", "widget is not supported by this SessionManager");
       return true;
     }
     const data = ctx.sessions.widget(resolved.key);
     if (data === undefined) {
       ctx.sendError(res, 404, "NotFoundError", `widget not found: ${publicSessionId(resolved.managed, resolved.key)}`);
       return true;
     }
     ctx.sendJson(res, 200, { data: toV2Widget(data, publicSessionId(resolved.managed, resolved.key)) });
     return true;
   }
5. 测试：
   - Track A：200 + schema 通过；未知会话 404；公开 alias 访问 200。
   - 负例：多余字段被 assertDoesNotMatchSchema 拒绝。
6. 运行 §6 全矩阵并做一次 Rune 真机确认。
```

---

*维护者提示：遇到“看似 UI bug”的问题，先证明 REST/SSE 数据正确（§7.3），再判断是否客户端渲染问题；Rune 的弹层和通知经常不在 AT-SPI 中，截图只能作为最后一层证据。*
