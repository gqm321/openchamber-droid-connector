# OpenCode 2.6.6 API 逐端点契约与映射手册

本手册基于 `docs/v2.6/opencode-2.6.6-openapi.json`（实测提取自 `opencode-cli v2.6.6`）编写。凡是文档中未展开的细粒度字段，均以该 JSON 文件为准。

---

## 0. 全局约定

### 0.1 认证与公共头
- **Basic Auth**：当服务端启用密码（设置 `OPENCODE_SERVER_PASSWORD`）时，除 WebSocket 携带有效单次 `ticket` 的请求外，所有 `/api/*` 请求必须携带：
  `Authorization: Basic <base64("opencode:" + password)>`
  校验失败返回 `401`：`{"_tag":"UnauthorizedError","message":"Authentication required"}`。
- **Location 解析优先级**：
  1. query `location[directory]`（Rune 常用，URL 编码为 `location%5Bdirectory%5D=...`）
  2. query `directory` 或 `location`
  3. header `x-opencode-directory`
  4. 服务端 `defaultDirectory`
- **Capabilities 头**：客户端可能发送 `X-OpenCode-Capabilities: experimental-media-uri,...`，服务端需在 CORS `Access-Control-Allow-Headers` 中放行：`Authorization, Content-Type, x-opencode-directory, x-opencode-ticket, X-OpenCode-Capabilities`。
- **标准错误体**：统一返回 `{"_tag":"<ErrorTag>","message":"<detail>"}`（例如 `NotFoundError`、`InvalidRequestError`、`UnauthorizedError`、`ForbiddenError`、`NotImplementedError`）。

### 0.2 严格 ID 前缀规则（OpenAPI 正则）
| 类型 | 正则 | 生成示例 |
| --- | --- | --- |
| `Session.ID` | `^ses` | `ses_<hex>`（恢复的旧 Droid UUID 必须通过稳定映射表包装为 `ses_` 开头） |
| `Session.Message.ID` | `^msg_` | `msg_<hex>` |
| `Form.ID` | `^frm_` | `frm_<hex>` |
| `Permission.ID` | `^per` | `per_<hex>` |
| `Pty.ID` | `^pty` | `pty_<hex>` |
| `Event.ID` | string | `evt_<hex>` |

---

## 1. Bootstrap 与元数据（Track A）

| Method & Path | 2.6.6 精确响应 / 关键必填字段 | 相对现有代码的改动 |
| --- | --- | --- |
| `GET /api/info` | `{ version: "2.6.6", pid, hostname, urls: [url], paths: { tmp }, capabilities: { persistentPty: true } }` | 新增 `hostname`、`capabilities`，默认版本升级至 `2.6.6` |
| `GET /api/location` | `{ directory, project: { id, directory, canonical } }` | 保持，确保 `project.id` 与 `/api/project` 一致（可用 canonical 路径的稳定 sha1 或 canonical 本身） |
| `GET /api/config` | `Config.Entry[]`（默认 `[]`） | 保持 |
| `GET /api/config/shell` | `Array<{ path: string, name: string, acceptable: boolean }>` | **新增**：探测系统可用 shell（如 `$SHELL`、`/bin/zsh`、`/bin/bash`、`/bin/sh`） |
| `GET /api/project` | `Array<{ id, canonical, vcs?: "git", name?, time: { created, updated, active? }, sandboxes: string[] }>` | 补 `sandboxes`（接入 `WorktreeManager` 返回的 worktree 目录列表）与 `vcs` 探测 |
| `PATCH /api/project/{projectID}` | 更新项目元信息（name/icon/commands），返回 `Project` | 补全必填字段 |
| `GET /api/provider` | `{ location, data: Provider.Info[] }`；必填：`id`, `name`, `activation` (`"enabled"`), **`package`**（如 `"@factory/droid"`） | **修复**：补充缺失的 `package`，去除多余字段 |
| `GET /api/model` | `{ location, data: Model.Info[] }`；支持 `types` 过滤；必填：`id`, `modelID`, `providerID`, `name`, `capabilities: { tools, input, output }`, `variants`, `time: { released }`, `cost`, `status`, `enabled`, `limit: { context, output }` | 对齐 `Model.Info` 严格字段，避免多余属性 |
| `GET /api/model/default` | `{ location, data: Model.Info \| null }` | 保持诚实解析，对齐 `Model.Info` |
| `GET /api/agent` | `{ location, data: Agent.Info[] }`；必填：`id`, `name`, **`request: { settings: {}, headers: {}, body: {} }`**, `mode` (`"primary"`), `hidden` (`false`), **`permissions: []`** | **修复**：补 `request` 和 `permissions`，删除非法的 `options` |
| `GET /api/agent/{agentID}` | `{ location, data: Agent.Info }` 或 404 | 同上 |
| `GET /api/command` | `{ location, data: [] }` | 保持 |
| `GET /api/skill` | `{ location, data: [] }` | 保持 |
| `GET /api/mcp` | `{ location, data: [] }`（或按 2.6.6 Schema 返回已加载本地插件信息） | **新增**（Rune 启动时请求） |
| `GET /api/plugin` | `{ location, data: [] }` | **新增**（Rune 启动时请求） |
| `GET /api/reference` | `{ location, data: [] }` | **新增** |
| `GET /api/integration` | `{ location, data: [] }` | **新增** |
| `GET /api/credential` | `{ data: [] }`（按 OpenAPI Schema 返回空数组） | **新增** |
| `GET /api/experimental/flag` | `{ location, data: {} }` | **新增** |
| `GET /api/experimental/migration/v1` | 按 OpenAPI Schema 返回已完成状态 | **新增** |

---

## 2. Session 与 Message 生命周期（Track A）

### 2.1 `Session.Info` 严格结构
必填：`id` (`^ses`), `projectID`, `cost`, `tokens: { input, output, reasoning, cache: { read, write } }`, `time: { created, updated, busy?, idle?, viewed?, archived? }`, `location: { directory }`。
可选：`parentID`, `fork: { sessionID, boundary }`, `agent`, `model: { id, providerID, variant? }`, `outcome` (`"succeeded"|"failed"|"interrupted"`), `title`, `subpath`, `metadata`, `permissions`, `revert`。

### 2.2 `Session.Message.Info` 严格结构
- **User**：`{ id: "msg_...", time: { created }, type: "user", text, files?, agents?, skills?, metadata? }`
- **Assistant**：`{ id: "msg_...", time: { created, firstToken?, streamed?, completed? }, type: "assistant", agent, model: { id, providerID, variant? }, content: Array<Text | Reasoning | Tool>, finish?, cost?, tokens?, error? }`
- **Tool block（严禁多余字段！）**：
  ```json
  {
    "type": "tool",
    "id": "<callID>",
    "name": "<toolName>",
    "executed": false,
    "time": { "created": 1700000000000, "ran": 1700000000001, "completed": 1700000000500 },
    "state": { ... }
  }
  ```
  - **必须删除**现有 `v2.ts` 中多余的 `callID`、`tool` 属性。
  - `time.created` 在 `streaming`（pending）态下也必须有值。
  - `state` 四种形态对照 `Session.Message.ToolState.*`（`streaming` / `running` / `completed` / `error`），按 OpenAPI 核对字段。

### 2.3 路由契约表
| Method & Path | 入参 / 查询参数 | 响应与状态码 | 相对现有代码改动 |
| --- | --- | --- | --- |
| `GET /api/session` | `limit`, `order` (`asc`\|`desc`), `search`, `parentID` (`"null"` 表示仅根会话), `archived` (`"true"`\|`"false"`), `directory`, `project`, `subpath`, `cursor` | `200 { data: Session.Info[], cursor: { previous, next } }` | **修复**：实现 `parentID=null`、`archived`、`order`、`project`、`cursor` 分页 |
| `POST /api/session` | `{ id?, parentID?, title?, agent?, model?, location?, metadata?, permissions? }` | `200 { data: Session.Info }` | 补 `id` 幂等复用、初始 `agent`/`model`/`metadata` |
| `GET /api/session/active` | 无 | `200 { data: Record<SessionID, { type: "running" }> }` | 确保 key 全为 `^ses` |
| `GET /api/session/{id}` | 无 | `200 { data: Session.Info }` | 同上 |
| `PATCH /api/session/{id}` | `{ title?, metadata?, permissions?, archived?: boolean \| null }` | `204` | **修复**：兼容 2.6.6 的布尔型 `archived`（true 归档 / false 取消归档）及 `metadata` 合并/更新，发 `session.archived`/`unarchived`/`renamed`/`metadata.updated` 事件 |
| `DELETE /api/session/{id}` | 无 | `204` | 保持 |
| `GET /api/session/{id}/message` | `limit`, `order`, `cursor`, `type` | `200 { data: Session.Message.Info[], cursor: { previous, next } }` | 补 `cursor` 分页与 `type` 过滤 |
| `GET /api/session/{id}/message/{mid}` | 无 | `200 { data: Session.Message.Info }` | 保持 |
| `POST /api/session/{id}/prompt` | `{ id?, text, files?, agents?, skills?, metadata?, delivery?: "steer"\|"queue", resume? }` | `200 { data: Session.Inbox.User }`（注意无顶层 `text`，在 `payload: { text, files?, ... }` 内！） | **修复**：解析 `files`（通过 `BlobStore`）；响应严格符合 `Session.Inbox.User` Schema；处理 `delivery` 与 Steer 逻辑 |
| `POST /api/session/{id}/fork` | `{ before?: MessageID }` | `200 { data: Session.Info }` | **新增**：调用 `sessions.fork(id, before)`，广播 `session.forked` |
| `POST /api/session/{id}/compact` | `{ id?, delivery? }` | `200 { data: Session.Inbox.Compaction }` | **修复**：原代码返回 `204`，必须改为 `200 { data: Session.Inbox.Compaction }` 并广播 `session.compaction.*` |
| `POST /api/session/{id}/interrupt` | query `resume?` | `200 { interrupted: boolean }` | **修复**：原代码返回 `{ data: true }`，必须改为 `{ interrupted: boolean }` |
| `POST /api/session/{id}/agent` | `{ agent: string }` | `204` | **修复**：实际记录并切换会话 agent（`build` / `plan`），广播 `session.agent.selected` |
| `POST /api/session/{id}/model` | `{ model: { id, providerID, variant? } }` | `204` | 保持并确保广播 `session.model.selected` |
| `POST /api/session/{id}/view` | `{ idle: number }` | `204` | **新增**：记录 `time.viewed`，广播 `session.viewed` |
| `GET /api/session/{id}/inbox` | 无 | `200 { data: Session.Inbox.Info[] }` | 接入 Steer/Queue 队列列表 |
| `PATCH /api/session/{id}/inbox/{inboxID}` | `{ delivery: "steer" \| "queue" }` | `204` | **新增** |
| `DELETE /api/session/{id}/inbox/{inboxID}` | 无 | `204` | **新增** |
| `POST /api/session/{id}/command` | `{ name, text?, files?, delivery? }` | `204` | **新增**：转发为对应 `/command` prompt 或内置 `/compact` |
| `POST /api/session/{id}/move` | `{ directory, delivery? }` | `204` | **新增**（若支持更新工作目录，否则 400/501） |

---

## 3. Permission、Form（AskUser / Plan）与 Blob 附件（Track C）

### 3.1 Permission 路由
`Permission.Request` 严格结构：
`{ id: "per_...", sessionID: "ses_...", action: string, resources: string[], save?: string[], metadata?: object, source?: object, message?: string }`
- 映射现有 `OCPermissionRequest`：`permission` → `action`，`patterns` → `resources`，`always` → `save`。

| Method & Path | 行为与契约 | 相对现有代码改动 |
| --- | --- | --- |
| `GET /api/permission/request` | 返回 `{ location, data: Permission.Request[] }`（当前 pending 权限列表） | **修复**（原返回空数组） |
| `GET /api/session/{id}/permission` | 返回 `{ data: Permission.Request[] }`（该会话 pending 权限） | **修复**（原返回空数组） |
| `GET /api/session/{id}/permission/{reqID}` | 返回 `{ data: Permission.Request }` 或 404 | **修复** |
| `POST /api/session/{id}/permission/{reqID}/reply` | 入参：`{ decision: "once" \| "always" \| "reject", message?: string }` → `204` | **修复**：字段名由 `reply` 改为 `decision`（可兼容回退读 `reply`），广播 `permission.replied` |
| `GET /api/permission/saved` | `{ data: [] }` | 保持 |
| `PATCH/DELETE /api/permission/saved/{id}` | `204` | 保持 |

### 3.2 Form 路由（承接 Droid `AskUser` 与 Plan 审批）
`Form.Info` 严格结构：
`{ id: "frm_...", sessionID: "ses_...", title: string, metadata?: object, fields: Form.Field[] }`
- **双向映射规则**：
  - `OCQuestionRequest`（内含 `questions: OCQuestionInfo[]`）→ 一张 `Form.Info`：
    - `id`：`frm_` + 映射的 requestId。
    - 每个 `OCQuestionInfo`（索引 `i`）映射为一个 `Form.Field`，`key: "q_" + i`，`title: q.header || q.question`，`description: q.question`：
      - `q.multiple === true` → `Form.MultiselectField` (`type: "multiselect"`, `options: [{ value: label, label, description }]`, `custom: q.custom ?? true`)
      - 否则（单选/文本）→ `Form.StringField` (`type: "string"`, `options: ...`, `custom: q.custom ?? true`)
  - 收到 `POST /api/session/{id}/form/{formID}/reply`，`body: { answer: Record<string, string | string[] | number | boolean> }`：
    - 按 `q_0`, `q_1`, ... 还原为 `answers: string[][]` 交给 `sessions.replyQuestion(origRequestId, answers)`。
  - 收到 `DELETE /api/session/{id}/form/{formID}`：
    - 调用 `sessions.rejectQuestion(origRequestId)`，广播 `form.cancelled`。

| Method & Path | 行为与契约 |
| --- | --- |
| `GET /api/form` | `{ location, data: Form.Info[] }` |
| `GET /api/session/{id}/form` | `{ data: Form.Info[] }` |
| `GET /api/session/{id}/form/{formID}` | `{ data: Form.Info }` 或 404 |
| `POST /api/session/{id}/form/{formID}/reply` | 入参 `{ answer: Form.Answer }` → `204` |
| `DELETE /api/session/{id}/form/{formID}` | 可选 query `message` → `204` |

### 3.3 附件与 Blob
- `POST /api/experimental/blob?name=...&sessionID=...`（raw binary body）→ `200 { data: Blob.Info }`；落盘至 `OCDROID_STATE_DIR/blobs/`。
- `GET /api/experimental/blob`、`GET /api/experimental/blob/{blobID}`、`GET /api/experimental/blob/{blobID}/content`、`DELETE /api/experimental/blob/{blobID}`。
- `PromptInput.FileAttachment` 解析：支持 `data:<mime>;base64,...`、`file://<absPath>`（及 `?start=N&end=M` 行切片）、以及引用已上传 blob 的 URI，转换为现有 `attachments.ts` 所需的内部附件格式交给 Droid。

---

## 4. 文件系统、Git VCS 与 Worktree（Track D）

### 4.1 文件系统（`/api/fs/*` 与 `/api/experimental/fs/*`）
**安全要求**：所有路径必须解析到当前 `location.directory`（或其合法 worktree）内部，拒绝 `..` 路径逃逸返回 `403`。
- `GET /api/fs/list?location[directory]=...&path=...` → `200 { location, data: Array<{ path: RelativePath, type: "file" | "directory" }> }`
- `GET /api/fs/find?location[directory]=...&query=...&type=file|directory&limit=...` → 优先用 `rg --files`（或 `fs` 遍历跳过 `.git`/`node_modules`）做模糊匹配，返回 `FileSystem.Entry[]`
- `GET /api/fs/read/*?location[directory]=...` → 返回文件二进制/文本内容，支持 `Content-Type`、`ETag`、`Last-Modified`、`Range` 单范围读取（Rune 预览与文件查看器会使用）
- `POST /api/experimental/fs/write?location[directory]=...&path=...`（raw binary body）→ 写文件并返回 `{ location, data: { path } }`
- `POST/DELETE /api/experimental/fs/watch` → 使用 `fs.watch` 监听目录变更，防抖后发 `filesystem.changed` SSE 事件（返回 `204`）

### 4.2 Git VCS（`/api/vcs/*`）
全部通过 `execFile("git", ..., { cwd: directory })` 实现（禁止 shell 拼接防止命令注入）：
- `GET /api/vcs` → `{ location, data: { provider: "git", branch: { current?, default? } } }`（非 git 仓库返回 `{ branch: {} }`）
- `GET /api/vcs/base` → `{ location, data: { name, ref, source: "default" | "reflog" } | null }`
- `GET /api/vcs/branch?search=...&limit=...` → `{ location, data: string[] }`
- `GET /api/vcs/status` → 解析 `git status --porcelain=v1` + `git diff --numstat`，返回 `{ location, data: Array<{ file, additions, deletions, status: "added"|"deleted"|"modified" }> }`
- `GET /api/vcs/diff?mode=working|staged|branch&base=...&context=3&untracked=true` → 返回 `{ location, data: Array<{ file, patch, additions, deletions, status }> }`（Rune Review 面板核心接口！）
- `POST /api/vcs/init` → `git init`，返回 `204`

### 4.3 Git Worktree（`/api/worktree*`，用户重点需求）
工作树根目录建议默认放在 `~/.local/share/opencode-droid/worktrees/<projectHash>/<name>`（或 `OCDROID_WORKTREE_DIR` 环境变量覆盖），同时通过 `git worktree list --porcelain` 识别仓库已有的所有 worktree。

| Method & Path | 入参 | 响应与行为 |
| --- | --- | --- |
| `GET /api/worktree?projectID=...` | `projectID` (required) | `200 Array<{ directory: AbsolutePath, strategy?: string }>`：运行 `git worktree list --porcelain`，过滤掉主仓库目录后返回（或按 OpenCode 约定列出全部/辅助 worktree，需与 `/api/project` 的 `sandboxes` 一致） |
| `POST /api/worktree` | `{ projectID, from?, branch?, directory?, name? }` | `200 { directory: AbsolutePath }`：若未传 `directory` 则自动生成路径；未传 `branch` 则生成分支名（如 `oc/<name>`）；执行 `git worktree add [-b <branch>] <dir> [<from>]`；支持在创建后异步广播 `worktree.updated` |
| `DELETE /api/worktree` | `{ projectID, directory, force: boolean }` | `204`：执行 `git worktree remove [--force] <directory>` + `git worktree prune`，广播 `worktree.updated` |
| `POST /api/worktree/refresh` | `{ projectID }` | `204`：重新扫描 `git worktree list --porcelain` 并更新缓存，广播 `worktree.updated` |

> **安全边界**：`DELETE /api/worktree` 必须校验目标 `directory` 确实是该 `projectID` 下的非主 worktree，严禁删除主仓库或无关目录。

---

## 5. 终端 PTY 与 Persistent-PTY（Track E，用户重点需求）

Rune Desktop 2.6.6 的内置终端面板通过 **`/api/experimental/persistent-pty/*`** 与 **`/api/experimental/session/{sessionID}/terminal*`** 工作，同时为兼容其他 V2 客户端，建议底层共用同一个 `PtyManager` 并同时暴露 `/api/pty/*`。

### 5.1 REST 端点契约

| Method & Path | 入参 | 响应与行为 |
| --- | --- | --- |
| `GET /api/experimental/session/{sessionID}/terminal` | path `sessionID` | `200 { data: PersistentPty.Info[] }` |
| `POST /api/experimental/session/{sessionID}/terminal` | `{ command?, args: string[], cwd?, title: string, env: Record<string,string>, size?: { cols, rows } }` | `200 { data: PersistentPty.Info }`：默认 shell 取 `$SHELL`（Linux `/bin/bash`），默认 cwd 取会话目录，生成 `pty_<id>`，启动 `node-pty`，广播 `persistent-pty.added` |
| `GET /api/experimental/session/{sessionID}/terminal/read?lines=...` | `lines?` | `200 { data: PersistentPty.ReadResult \| null }`：读取该会话最近活跃终端的尾部文本与光标 |
| `GET /api/experimental/persistent-pty/{ptyID}` | path `ptyID` | `200 { data: PersistentPty.Info }` 或 404 |
| `PUT /api/experimental/persistent-pty/{ptyID}` | `{ attachmentID?, size?: { cols, rows }, title?: string \| null }` | `200 { data: PersistentPty.Info }`：resize PTY 或修改 `userTitle`（`null` 清空），广播 `persistent-pty.updated` |
| `DELETE /api/experimental/persistent-pty/{ptyID}` | path `ptyID` | `204`：终止进程、释放资源，广播 `persistent-pty.removed` |
| `GET /api/experimental/persistent-pty/{ptyID}/snapshot` | path `ptyID` | `200 { data: { info, text, checkpoint: "<base64>", cursor: { x, y } } }` |
| `POST /api/experimental/persistent-pty/{ptyID}/connect-token` | **必须带请求头 `x-opencode-ticket: 1`**（否则 403） | `200 { data: { ticket, expires_in: 60 } }`：签发 60s 有效的单次 ticket |
| `POST /api/experimental/persistent-pty/handoff` | 无 | `200 { handoff: null }` |
| `POST /api/experimental/persistent-pty/shutdown` | 无 | `204`：关闭全部活跃 PTY |
| `GET/POST/PUT/DELETE /api/pty*` + `/connect-token` + `/connect` | 对应 OpenAPI `/api/pty/*` | 复用同一 `PtyManager`，返回 `Pty` 对象并广播 `pty.created/updated/exited/deleted` |

`PersistentPty.Info` 必填字段（12 个，缺一不可）：
`id` (`^pty`), `title`, `command`, `args`, `cwd`, `status` (`"running"|"exited"`), `pid`, `sessionID`, `userTitle` (`string | null`), `foregroundProcess` (`string | null`), `size: { cols, rows }`, `output: { head, tail }`（已退出时附带 `exitCode`）。

### 5.2 Persistent-PTY WebSocket 帧协议（实测自 `opencode-cli v2.6.6`）

- **连接 URL**：
  `GET /api/experimental/persistent-pty/{ptyID}/connect?ticket=<t>&cursor=<N>&attachment_id=<uuid>&role=<controller|observer>&takeover=<true|false>&input_protocol=<0|1>`
- **鉴权**：若带 `ticket`，必须消费对应 `ptyID` 的有效单次 ticket（无效/过期返回 `403`）；未带 `ticket` 时校验 Basic Auth（失败 `401`）。
- **不存在的 PTY**：升级后以 close code **`4404`**（reason `"terminal unavailable"`）关闭。
- **Server → Client 序列**：
  1. 连接就绪首帧（**Text JSON**）：
     ```json
     {
       "type": "attached",
       "attachmentID": "<attachment_id>",
       "inputProtocol": 1,
       "info": { "...PersistentPty.Info..." },
       "role": "controller",
       "generation": 1,
       "replay": {
         "requestedOffset": 0,
         "availableOffset": 0,
         "endOffset": 1024,
         "truncated": false
       }
     }
     ```
  2. 若 `replay` 有历史数据，发 1 帧 **Binary**（原始 PTY 字节流）。
  3. 回放结束帧（**Text JSON**）：`{"type":"replay_complete","endOffset":1024}`。
  4. 实时流：
     - PTY stdout 数据：直接发送 **Binary 帧**（原始字节）。
     - 控制/状态事件（**Text JSON**）：
       - `{"type":"resized","cols":120,"rows":40,"generation":2,"checkpoint":"<base64>"}`
       - `{"type":"exited","exit_code":0,"signal":null,"final_offset":2048,"exited_at":1700000000000}`
       - `{"type":"controller_changed","attachment_id":"...","generation":2}`
       - `{"type":"title_changed","title":"..."}`
       - `{"type":"foreground_process_changed","process":"vim"}`
     - 心跳（每 20 秒，**Text JSON**）：`{"type":"keepalive"}`。
- **Client → Server 帧**：
  - 当 `input_protocol=0`（默认）：收到的 Text/Binary 帧直接写入 PTY。
  - 当 `input_protocol=1`（**Rune Desktop 默认使用**）：收到长度 ≥ 5 字节的 **Binary 帧**（网络字节序 Big-Endian）：
    - `byte[0]` (`kind`)：`0` = 仅控制/resize，`1` = 输入数据（可同时更新尺寸）
    - `uint16_be(byte[1..2])` = `cols`（必须 > 0）
    - `uint16_be(byte[3..4])` = `rows`（必须 > 0）
    - `byte[5..]` = 当 `kind === 1` 时写入 PTY stdin 的原始字节。

---

## 6. 上下文用量与 Factory 配额（Track D）

- **`GET /api/experimental/session/{sessionID}/context/usage`**
  - 基于当前会话最新一次模型调用的 token 统计与模型 `limit.context`，返回严格符合 `SessionContextUsage.Info` 的对象（11 个必填字段：`sessionID`, `throughSeq`, `compacted`, `compactionCount`, `estimatedTotal`, `window`, `cache`, `media`, `prompt`, `buckets`, `steps`，具体子字段见 `opencode-2.6.6-openapi.json`）。
- **`GET /api/experimental/usage/limits`**
  - 复用现有 `contrib/quota-patch/factory.js` 中对 `https://api.factory.ai/api/billing/limits` 的拉取与解析逻辑（使用同一 `FACTORY_API_KEY`，带 60s 内存缓存避免高频请求）。
  - 映射为 `UsageLimits.Info`：`{ workspace: { id: "factory", name: "Factory Droid", usageURL: "https://app.factory.ai/settings/billing" }, go: { rolling: <5h>, weekly: <weekly>, monthly: <monthly> }, budgets: [] }`，其中每个 Meter 为 `{ percent, limited: percent >= 100, resetsAt }`。
  - **收益**：Rune Desktop 原生用量弹窗即可直接显示 Factory Droid 的 5h / weekly / monthly 配额，无需对桌面端打任何二进制补丁。
