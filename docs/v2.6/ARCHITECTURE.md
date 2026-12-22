# 总体架构与技术设计（OpenCode V2.6 + Rune 2.6.6）

## 1. 系统拓扑

OpenCode Desktop 2.6.6 采用 Rust 原生 GUI 框架 **Rune**（`squashfs-root/usr/bin/opencode`），通过标准 HTTP + SSE + WebSocket 与服务端通信。适配器保持现有核心（`@factory/droid-sdk` 驱动的 `SessionManager`）不变，在协议层升级为模块化的 `src/v2/`，同时保留 V1（OpenChamber 1.24.x）路由可用。

```
┌──────────────────────────────────────────────────────────────────────┐
│  OpenCode Desktop 2.6.6 (Rune / Rust Native Client)                  │
│  ├─ REST Client (ureq + Rust serde 严格反序列化, Basic Auth)           │
│  ├─ SSE Reactor (GET /api/event, server.connected + : heartbeat)     │
│  └─ Terminal WS (GET /api/experimental/persistent-pty/:id/connect)   │
└───────────────┬──────────────────────┬────────────────────┬──────────┘
                │ HTTP + Basic Auth    │ SSE                │ WebSocket (input_protocol=1)
                ▼                      ▼                    ▼
┌──────────────────────────────────────────────────────────────────────┐
│  AdapterServer (src/server.ts)                                       │
│  ├─ V1 Routes (/event, /session/*, /question/*, ...)  [保持兼容]       │
│  └─ V2.6 Dispatcher (src/v2/router.ts) + HTTP Upgrade Handler (WS)   │
│       ├─ auth.ts              (Basic Auth + 单次 Ticket 鉴权)         │
│       ├─ serializers.ts       (严格对齐 2.6.6 Schema 的序列化器)       │
│       ├─ events.ts            (V2EventTranslator + durable 序列号)    │
│       ├─ routes-bootstrap.ts  (/api/info, location, model, agent...) │
│       ├─ routes-session.ts    (/api/session/*, message, fork, ...)   │
│       ├─ forms.ts + routes-interactive.ts (Permission/Form/Blob)     │
│       ├─ workspace-fs.ts / workspace-vcs.ts / worktree.ts / usage.ts │
│       └─ pty-manager.ts + pty-ws.ts + routes-pty.ts (node-pty + ws)  │
└───────────────┬──────────────────────┬────────────────────┬──────────┘
                │                      │                    │
                ▼                      ▼                    ▼
     SessionManager (现有)        Local FS & Git         node-pty 进程池
     └─ @factory/droid-sdk       (fs, rg, git cli)      (bash/zsh/sh)
```

## 2. Rune 原生桌面端与 Electron/Web 的关键差异（必读约束）

1. **Rust 强类型严格反序列化**：
   - `opencode-2.6.6-openapi.json` 中几乎所有对象带有 `additionalProperties: false` 与明确的 `required` 字段。
   - **禁止向响应对象塞入 V1 遗留字段或多余字段**（例如现有 `src/v2.ts` 在 Tool Content 中多写了 `callID` 和 `tool`，必须移除）。
   - 所有可空字段必须按 Schema 精确区分“省略（optional）”与“`null`（nullable）”。
2. **ID 前缀强校验**：
   - `Session.ID`: 必须匹配 `^ses`（如 `ses_<id>`）。注意核查从 `~/.factory/sessions/` 恢复的旧 Droid 会话 ID 是否已带 `ses` 前缀；若不带，需在 V2 边界或 `SessionManager` 中建立稳定的双向 ID 映射，确保对外暴露的 `Session.ID` 永远以 `ses` 开头！
   - `Session.Message.ID`: 必须匹配 `^msg_`。
   - `Form.ID`: 必须匹配 `^frm_`。
   - `Permission.ID`: 必须匹配 `^per`。
   - `Pty.ID`: 必须匹配 `^pty`。
   - `Event.ID`: 建议使用 `evt_<uuid/ulid>`。
3. **强制认证（Basic Auth）**：
   - 2.6.6 客户端默认使用 HTTP Basic Auth，用户名固定为 `opencode`，密码为 `OPENCODE_SERVER_PASSWORD`。
   - WebSocket 握手不能方便携带 Basic Auth 头时，走单次 `ticket`（通过 `POST .../connect-token` 带 `x-opencode-ticket: 1` 头换取）。
   - 当未配置 `OPENCODE_SERVER_PASSWORD` 时，为兼容本地旧版 `v2-smoke` / OpenChamber 2.0.4 测试，可由环境变量控制（如 `OCDROID_ALLOW_UNAUTH=1` 时免认证，或默认在设置 `OPENCODE_SERVER_PASSWORD` 时强制启用 Basic Auth；推荐策略：设置了 `OPENCODE_SERVER_PASSWORD` 即严格校验 Basic Auth，未设置时允许免认证并在启动日志提示）。
4. **版本匹配与 Capabilities 协商**：
   - Rune Desktop 2.6.6 对服务端版本号有兼容性校验，`/api/info` 默认返回 `version: "2.6.6"`（支持 `OCDROID_V2_VERSION` 覆盖），且 `--version` 默认输出 `opencode v2.6.6`。
   - `/api/info` 必须包含 `capabilities: { persistentPty: true }`，让 Rune 桌面端激活内置终端面板。

## 3. 目录与模块划分（为多 Agent 并行零冲突设计）

将现有的单一 `src/v2.ts` 和 `src/server.ts#handleV2` 拆分为独立的 `src/v2/` 目录：

```
src/
├─ server.ts                  # 精简：保留 V1 路由，将 /api/* 与 WS upgrade 委派给 src/v2/
├─ cli.ts                     # 增加 --version 2.6.6、OPENCODE_SERVER_PASSWORD 提示
├─ sessions.ts                # 仅在 Phase 2 做最小增量扩展（暴露 agent/model/inbox/question/permission 钩子）
├─ types.ts                   # 扩展内部 OCEvent（增加 compaction/inbox/worktree/pty/vcs 等事件）
└─ v2/
   ├─ types.ts                # [Phase 0] V2.6 核心 DTO、共享 Context 接口、错误码辅助
   ├─ auth.ts                 # [Phase 0] Basic Auth 校验 + TicketStore（供 PTY WS 复用）
   ├─ router.ts               # [Phase 0] V2 HTTP 路由分发 + 错误统一包装 + Upgrade 分发
   ├─ serializers.ts          # [Track A] OCSession/OCMessage/Catalog -> 严格 2.6.6 DTO + Session ID 映射
   ├─ routes-bootstrap.ts     # [Track A] /api/info, location, config, project, provider, model, agent, command, skill, mcp, plugin
   ├─ routes-session.ts       # [Track A] /api/session* (list/create/active/get/patch/delete/message/prompt/fork/compact/interrupt/agent/model/view/inbox)
   ├─ events.ts               # [Track B] V2EventTranslator (OCEvent + V2原生事件 -> 严格 2.6.6 V2Event + durable seq)
   ├─ forms.ts                # [Track C] OCQuestionRequest <-> V2 Form 双向转换与状态表 (frm_ ID)
   ├─ blobs.ts                # [Track C] /api/experimental/blob 存储 + PromptInput.FileAttachment URI 解析
   ├─ routes-interactive.ts   # [Track C] /api/permission/*, /api/session/:id/permission*, /api/form, /api/session/:id/form*, /api/experimental/blob*
   ├─ workspace-fs.ts         # [Track D] 安全路径校验 + list/find/read/write/watch
   ├─ workspace-vcs.ts        # [Track D] git 子进程封装 (branch/base/status/diff/init)
   ├─ worktree.ts             # [Track D] Git Worktree 管理 (list/create/remove/refresh + SSE 事件)
   ├─ usage.ts                # [Track D] context/usage 估算 + Factory billing -> UsageLimits.Info
   ├─ routes-workspace.ts     # [Track D] /api/fs/*, /api/experimental/fs/*, /api/vcs/*, /api/worktree*, /api/experimental/usage/limits, /api/experimental/session/:id/context/usage
   ├─ pty-manager.ts          # [Track E] node-pty 进程池、环形输出缓冲、offset/cursor、controller/observer、snapshot、read
   ├─ pty-ws.ts               # [Track E] WebSocket 升级与帧协议（input_protocol=0/1、attached/replay/keepalive）
   └─ routes-pty.ts           # [Track E] /api/pty/* + /api/experimental/persistent-pty/* + /api/experimental/session/:id/terminal*
```

### 共享上下文接口（`src/v2/types.ts` 中由 Phase 0 定义）

为使 Track A–E 各自独立开发与单测，每个路由子模块只依赖一个统一的只读上下文 `V2Context`（可用 Mock 替换进行单元测试）：

```ts
export interface V2RouteResult {
  handled: boolean;
}

export interface V2Context {
  defaultDirectory: string;
  serverUrl: string;
  v2Version: string;
  sessions: SessionManagerLike;         // 对 SessionManager 的最小接口抽象
  getCatalog: () => Promise<CatalogLike>;
  emitV2Event: (directory: string, event: V2Envelope) => void;
  tickets: TicketStore;                 // 单次 WebSocket ticket 签发与消费
  forms: FormBridgeLike;                // Track C 实现，Track B/A 通过接口调用
  blobs: BlobStoreLike;                 // Track C 实现，Track A /prompt 通过接口解析附件
  worktrees: WorktreeManagerLike;       // Track D 实现，Track A /project 可读取 sandboxes
  ptys: PtyManagerLike;                 // Track E 实现
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  readRawBody: (req: IncomingMessage, maxBytes?: number) => Promise<Buffer>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendEmpty: (res: ServerResponse, status?: number) => void;
  sendError: (res: ServerResponse, status: number, tag: string, message: string) => void;
}
```

## 4. 新增依赖选型

在现有 `package.json` 基础上，建议仅新增必要且成熟的依赖：

| 依赖 | 类型 | 用途 | 备注 |
| --- | --- | --- | --- |
| `ws` + `@types/ws` | runtime + dev | 处理 `http.Server` 的 WebSocket `upgrade` 事件，服务 `/api/pty/:id/connect` 与 `/api/experimental/persistent-pty/:id/connect` | 轻量、无框架侵入 |
| `node-pty` | runtime | 创建真实伪终端（Linux/macOS/Windows ConPTY），支持 resize、信号与前后台进程 | 需注意原生编译与 `allowScripts`；若环境构建失败，提供清晰错误降级 |
| `ajv` + `ajv-formats` | devDependencies | 在契约测试中直接加载 `docs/v2.6/opencode-2.6.6-openapi.json` 校验每个响应与 SSE 帧 | 防止 Rust 反序列化失败的核心防线 |

## 5. Rune Desktop 接入模式

1. **主力模式（开发与日常推荐）：外部 Server 直连**
   - 独立启动适配器：`OPENCODE_SERVER_PASSWORD=<pwd> ./bin/opencode-droid serve --hostname 127.0.0.1 --port 4096`
   - 启动 Rune 桌面端：`OPENCODE_NO_LOCAL_SERVER=1 OPENCODE_SERVER_URL=http://127.0.0.1:4096 OPENCODE_SERVER_PASSWORD=<pwd> ./squashfs-root/AppRun`
   - 或者在 Rune 桌面端 UI 的 **Add server** 中填写 `http://127.0.0.1:4096` 与密码。
2. **可选模式（Phase 2 完成后）：本地 Sidecar 包装**
   - 提供一个脚本包装器，兼容 `opencode serve [--service] --hostname H --port P` 与 `--version`（返回 `opencode v2.6.6`），按需支持写入/兼容 `~/.config/opencode/service.json`。

## 6. 明确的功能边界与降级策略

以下 2.6.6 端点不属于 Droid 适配器核心能力，统一给出确定性降级，避免无谓消耗开发量：

| 能力 | 策略 |
| --- | --- |
| Session Revert (`/revert/*`) | 返回 `501` 与清晰说明（Droid 不支持原位回退，引导使用 Fork） |
| Remote Machines (`/api/experimental/machine/*`) | 返回空列表 / `501` |
| Push Notifications (`/api/experimental/push/*`) | 返回默认关闭态 / `501` |
| Automations (`/api/experimental/automation/*`) | `GET` 返回 `{ data: [] }`，写操作 `501` |
| Cloud Artifacts / Voice / Media Generate | `GET` 返回空列表，生成类 `501` |
| Built-in Browser Tunnel (`/api/experimental/browser/tunnel`) | 返回 `501` 或不支持提示 |
| Persistent PTY Handoff (`/api/experimental/persistent-pty/handoff`) | 返回 `{ handoff: null }`（进程内管理 PTY，无需跨 daemon handoff） |
| V1 Migration (`/api/experimental/migration/v1`) | 返回已完成/无需迁移状态 |
| Feature Flags (`/api/experimental/flag`) | 返回 `{ location, data: {} }` |
| Plugins / Skills / Commands / MCP 管理 | `GET` 返回 `{ location, data: [] }`（或复用现有本地 plugin 信息） |
