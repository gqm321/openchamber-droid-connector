# 多 Agent 并行开发任务编排手册

本手册面向项目调度者（人或编排 Agent）及各个执行编码的子 Agent，将开发任务拆分为 **Phase 0（基座）→ Phase 1（5 路完全并行）→ Phase 2（集成联调）**。

> **防冲突核心原则**：Phase 1 中的 Track A / B / C / D / E 各自拥有**完全不重叠的文件独占清单**，严禁修改其他 Track 的文件或提前改动 `src/server.ts`、`src/sessions.ts`。任何跨模块协作都通过 Phase 0 在 `src/v2/types.ts` 中定义好的 TypeScript 接口解耦。

---

## Phase 0：基座与契约测试脚手架（单 Agent，先行合入）

**目标**：建立共享接口、认证层、路由总分发器与 OpenAPI 2.6.6 契约校验基座，让 Phase 1 的 5 个 Agent 可以零阻塞并行开发并独立跑单测。

- **负责文件**：
  - `package.json`（添加 `ws`、`@types/ws`、`node-pty`，devDeps 添加 `ajv`、`ajv-formats`，新增 `"v26-contract": "tsx contrib/v26-contract.ts"` 脚本；运行 `npm install` 验证原生模块编译通过）
  - `src/v2/types.ts`（定义 `V2Context`、`SessionManagerLike`、`FormBridgeLike`、`BlobStoreLike`、`WorktreeManagerLike`、`PtyManagerLike`、`V2Envelope` 及核心 2.6.6 类型）
  - `src/v2/auth.ts`（实现 HTTP Basic Auth 校验：`opencode:<OPENCODE_SERVER_PASSWORD>`；以及内存态单次 `TicketStore`：`issue(scope, ttlSec)` / `consume(scope, ticket)`）
  - `src/v2/router.ts`（`createV2Router(ctx)` 与 `handleV2Upgrade(req, socket, head, ctx)` 骨架，按路径前缀委派到 5 个 Track 的子路由器，未实现路由默认返回标准 404/501 错误体）
  - `contrib/v26-contract-harness.ts`（加载 `docs/v2.6/opencode-2.6.6-openapi.json`，用 Ajv 编译关键 Schema 校验函数：`assertMatchesSchema(schemaName, data)` 与 `assertMatchesV2Event(frame)`，供所有 Track 复用）
- **验收标准**：
  - `npm run typecheck` 通过
  - `contrib/v26-contract-harness.ts` 自检能成功编译 2.6.6 OpenAPI Schema 并拦截故意构造的非法对象（如缺少 `package` 的 Provider、多余字段的 Tool）

---

## Phase 1：5 路完全并行开发（Track A – E）

以下 5 个 Track 可在不同 Agent / Harness 中**同时启动**。

### Track A：Bootstrap + Session/Message 路由与严格序列化
- **参考文档**：`ARCHITECTURE.md` §2-§3、`API-CONTRACT.md` §0-§2
- **独占文件**：
  - `src/v2/serializers.ts`
  - `src/v2/routes-bootstrap.ts`
  - `src/v2/routes-session.ts`
  - `contrib/v26-track-a.test.ts`（基于 Mock `V2Context` + `v26-contract-harness` 的单元测试）
- **核心任务**：
  1. 在 `serializers.ts` 实现严格对齐 2.6.6 Schema 的序列化函数：`toV2Session`、`toV2Message`、`toV2Provider`（必填 `package`）、`toV2Model`、`toV2Agent`（必填 `request`/`permissions`，无 `options`），并实现旧 Droid UUID ↔ `^ses` 前缀 ID 的稳定双向映射。
  2. 移除 Tool Content 中多余的 `callID`/`tool` 属性，保证 `time.created` 必填。
  3. 在 `routes-bootstrap.ts` 实现 `/api/info`（`version: "2.6.6"`, `hostname`, `capabilities: { persistentPty: true }`）、`/api/location`、`/api/config`、`/api/config/shell`、`/api/project*`（聚合 `worktrees.list` 到 `sandboxes`）、`/api/provider*`、`/api/model*`、`/api/agent*`、`/api/command`、`/api/skill`、`/api/mcp`、`/api/plugin`、`/api/reference`、`/api/integration`、`/api/credential`、`/api/experimental/flag`、`/api/experimental/migration/v1`。
  4. 在 `routes-session.ts` 实现全部 `/api/session*` 路由：补全 `GET /api/session` 的 `parentID=null`、`archived`、`order`、`cursor` 分页；修复 `POST .../interrupt` 返回 `{ interrupted }`；修复 `POST .../compact` 返回 `200 { data: Session.Inbox.Compaction }`；新增 `POST .../fork`（入参 `before`）、`POST .../view`、`POST .../command`、`GET/PATCH/DELETE .../inbox*`；接入 `POST .../agent` 真实切换与 `POST .../prompt` 的 `files`（调用 `ctx.blobs.resolveAttachments`）及 `Session.Inbox.User` 严格响应格式。
- **验收标准**：`npm run typecheck` 通过；`npx tsx contrib/v26-track-a.test.ts` 全部 HTTP 响应通过 Ajv OpenAPI 2.6.6 校验。

### Track B：V2.6 SSE 事件状态机（`V2EventTranslator`）
- **参考文档**：`SSE-EVENTS.md` 全文、`opencode-2.6.6-openapi.json` (`V2Event`)
- **独占文件**：
  - `src/v2/events.ts`
  - `contrib/v26-track-b.test.ts`
- **核心任务**：
  1. 重写 `V2EventTranslator`，支持每个 `aggregateID` 单调递增的 `durable: { aggregateID, seq, version: 1 }` 分配（不随 `session.idle` 重置，仅 `session.deleted` 清理）。
  2. 实现 `server.connected` 首帧工厂（含 `data.stream` UUID）与 `types` 查询参数过滤辅助器。
  3. 完整覆盖 `SSE-EVENTS.md` §2.1–§2.4 所有事件映射：
     - `session.created`（补 `slug`/`version`）、`session.renamed`、`session.archived`/`unarchived`、`session.metadata.updated`、`session.agent.selected`、`session.model.selected`、`session.forked`、`session.viewed`
     - `session.step.started`（补 `started`）、`first-token`、`streamed`、`ended`、`failed`
     - `session.text.*`、`session.reasoning.*`、`session.tool.*`（含 abort/idle 时清理 dangling tools）
     - `session.compaction.started/delta/ended/failed`
     - `session.inbox.enqueued/delivered/cancelled/delivery.changed`
     - `permission.asked`（字段 `action`/`resources`/`save`）、`permission.replied`
     - `form.created`（通过注入的 `FormBridgeLike` 转换）、`form.replied`、`form.cancelled`
- **验收标准**：`npx tsx contrib/v26-track-b.test.ts` 回放完整会话（对话 + 工具 + 权限 + AskUser + Plan + Compact + Steer + Abort）生成的每一帧全部通过 `assertMatchesV2Event` 校验。

### Track C：Permission + Form（AskUser/Plan）+ 附件/Blob
- **参考文档**：`API-CONTRACT.md` §3
- **独占文件**：
  - `src/v2/forms.ts`
  - `src/v2/blobs.ts`
  - `src/v2/routes-interactive.ts`
  - `contrib/v26-track-c.test.ts`
- **核心任务**：
  1. `forms.ts`：实现 `FormBridge`，维护 `OCQuestionRequest` ↔ `Form.Info`（`^frm_` ID）的双向映射表，支持单选（`Form.StringField`）、多选（`Form.MultiselectField`）、自由文本与自定义选项，并将 `Form.Answer` 无损还原为 `answers: string[][]` 交给 `sessions.replyQuestion`。
  2. `blobs.ts`：实现 `BlobStore`（持久化在 `OCDROID_STATE_DIR/blobs/`），支持二进制上传/元数据列表/读取/删除，并实现 `resolveAttachments(files: PromptInput.FileAttachment[], directory: string)` 解析 `data:` URL、`file:` 路径（含 `?start=&end=` 切片）及 blob 引用，输出 `attachments.ts` 兼容格式（带 20 MB 上限与路径校验）。
  3. `routes-interactive.ts`：实现 `/api/permission/request`、`/api/permission/saved*`、`/api/session/:id/permission*`（`reply` 优先读 `body.decision`，兼容回退 `body.reply`）、`/api/form`、`/api/session/:id/form*`、`/api/experimental/blob*`。
- **验收标准**：`npx tsx contrib/v26-track-c.test.ts` 覆盖 Permission 审批、多题单选+多选 Form 往返、Plan 审批卡片转换、Blob 上传下载与 `file:`/`data:` 附件解析，全部通过 OpenAPI Schema 校验。

### Track D：文件系统 + Git VCS + Worktree + 上下文与 Factory 配额
- **参考文档**：`API-CONTRACT.md` §4 & §6
- **独占文件**：
  - `src/v2/workspace-fs.ts`
  - `src/v2/workspace-vcs.ts`
  - `src/v2/worktree.ts`
  - `src/v2/usage.ts`
  - `src/v2/routes-workspace.ts`
  - `contrib/v26-track-d.test.ts`
- **核心任务**：
  1. `workspace-fs.ts`：安全路径解析（防 `..` 逃逸），实现 `list`、`find`（优先 `rg --files`，回退递归遍历）、`read`（含 `ETag`、`Last-Modified`、`Range`）、`write`、`watch/unwatch`（防抖发 `filesystem.changed` SSE 事件）。
  2. `workspace-vcs.ts`：`execFile("git", ...)` 实现 `info`、`base`、`branch`、`status`、`diff`（支持 `mode=working|staged|branch`、`context`、`untracked`，返回标准 `FileDiff.Info[]`）、`init`。
  3. `worktree.ts`：实现 `WorktreeManager`（`list`、`create`、`remove`、`refresh`），解析 `git worktree list --porcelain`，严格校验删除目标不是主仓库，状态变更时发 `worktree.updated` SSE 事件。
  4. `usage.ts`：实现 `context/usage` 组装（11 个必填字段对齐 `SessionContextUsage.Info`）；将 `contrib/quota-patch/factory.js` 的 Factory Billing 拉取逻辑移植为 TypeScript，带 60s 缓存映射为 `UsageLimits.Info`（`go.rolling/weekly/monthly`）。
  5. `routes-workspace.ts`：挂载上述全部路由。
- **验收标准**：`npx tsx contrib/v26-track-d.test.ts` 在真实临时 Git 仓库中验证文件读写/越界拒绝、Git status/diff、Worktree 创建→列表→刷新→删除全流程，以及 UsageLimits Mock 响应校验，全部通过 OpenAPI Schema 校验。

### Track E：终端 PTY & Persistent-PTY（REST + WebSocket）
- **参考文档**：`API-CONTRACT.md` §5
- **独占文件**：
  - `src/v2/pty-manager.ts`
  - `src/v2/pty-ws.ts`
  - `src/v2/routes-pty.ts`
  - `contrib/v26-track-e.test.ts`
- **核心任务**：
  1. `pty-manager.ts`：基于 `node-pty` 实现 `PtyManager`：
     - 生成 `^pty` ID，按 `sessionID` 索引，维护环形输出缓冲区（如 2 MiB）与单调递增字节偏移 `output: { head, tail }`，支持从指定 `cursor` 回放。
     - 维护 `size: { cols, rows }`、`userTitle`、`foregroundProcess`（Linux 可选读 `/proc/<pid>` 或进程组）、`status`、`exitCode`、`attachment` 角色（`controller` / `observer` / `takeover`）与 `generation` 计数。
     - 实现 `snapshot()`、`readLines(sessionID, lines)`、`resize()`、`rename()`、`kill()`、`shutdownAll()`，生命周期变更时通过 `ctx.emitV2Event` 广播 `persistent-pty.*` 与 `pty.*` 事件。
  2. `pty-ws.ts`：使用 `ws` (`WebSocketServer({ noServer: true })`) 严格按 `API-CONTRACT.md` §5.2 实现升级鉴权（消费单次 `ticket` 或 Basic Auth）、不存在返回 close code `4404`、首帧 `attached` + 回放 Binary + `replay_complete`、实时 Binary stdout、`resized`/`exited`/`keepalive`（20s）文本帧，以及 **`input_protocol=1` 的 5 字节大端头二进制输入/resize 解析**（`kind=0` control，`kind=1` input）。
  3. `routes-pty.ts`：实现 `/api/experimental/session/:id/terminal*`、`/api/experimental/persistent-pty/*`（注意 `/connect-token` 必须校验 `x-opencode-ticket: 1`）以及 `/api/pty/*`。
- **验收标准**：`npx tsx contrib/v26-track-e.test.ts` 启动真实 HTTP+WS 服务器，创建真实 shell PTY，换取 ticket，通过 WebSocket（`input_protocol=1`）发送 `echo HELLO_PTY\r` 与 resize 帧，验证收到 `attached`、`replay_complete`、包含 `HELLO_PTY` 的 Binary 输出帧、断线带 `cursor` 重连不丢字节、以及关闭退出，REST 响应全部通过 OpenAPI Schema 校验。

---

## Phase 2：集成总装、回归测试与 Rune 真机联调（单 Agent）

**前提**：Phase 1 的 Track A–E 均已完成并通过各自单测。

- **负责文件**：
  - `src/server.ts`（删除旧 `handleV2`，接入 `src/v2/router.ts` 与 `server.on("upgrade", ...)`；将 `sseClients` 的 V2 分支接入新版 `V2EventTranslator` 与 `types` 过滤；在 `stop()` 时调用 `ptys.shutdownAll()` 与清理 fs watchers）
  - `src/sessions.ts` & `src/types.ts`（补齐最小钩子：对外暴露 `setAgent(sessionId, agent)`、`getSessionAgent(sessionId)`、compaction 开始/结束事件、inbox/steer 队列状态查询与取消、pending permission/question 按 session 查询）
  - `src/cli.ts`（`--version` 默认更新为 `opencode v2.6.6`；若设 `OPENCODE_SERVER_PASSWORD` 在启动日志提示已启用 Basic Auth）
  - 删除被替代的旧 `src/v2.ts`（或保留 re-export 以防外部脚本引用）
  - 更新 `contrib/v2-smoke.ts` 并新增 `contrib/v26-e2e-smoke.ts`
- **验收标准**：
  1. `npm run typecheck` 与 `npm run build` 零报错。
  2. 原有 V1 测试不回归（`npm run smoke`、`permission-smoke`、`question-smoke`、`fork-smoke`、`steer-smoke`）。
  3. 新的 V2.6 契约测试与 Track A–E 全量测试通过。
  4. 按照 `docs/v2.6/RUNE-TESTING.md` 使用工作目录中的 Rune Desktop 2.6.6 真机完成端到端联调清单。
