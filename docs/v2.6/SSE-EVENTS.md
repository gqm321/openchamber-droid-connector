# OpenCode 2.6.6 SSE 事件翻译规范（`/api/event`）

本规范定义 `src/v2/events.ts`（Track B）及所有会主动发出 V2 事件的模块（Track A/C/D/E）必须遵守的 SSE 帧格式与状态机规则。字段定义均以 `docs/v2.6/opencode-2.6.6-openapi.json` 中的 `V2Event` 联合类型为唯一事实来源。

---

## 1. 传输层与帧格式

- **端点**：`GET /api/event[?types=t1,t2,...]`
  - 若带 `types` 查询参数（逗号分隔或重复参数），只向该订阅者发送白名单中的 `event.type`（`server.connected` 始终发送）。
- **响应头**：
  ```
  Content-Type: text/event-stream
  Cache-Control: no-cache
  Connection: keep-alive
  ```
- **连接首帧（实测自 `opencode-cli v2.6.6`）**：
  ```
  data: {"id":"evt_<hex>","type":"server.connected","data":{"stream":"<uuid>"}}

  ```
  注意：`server.connected` 的 `data` 必须包含 `stream`（本次连接唯一 UUID）。
- **保活**：每 10 秒发送 SSE 注释帧 `: heartbeat\n\n`（兼容 OpenChamber 20s 超时与 Rune SSE Reactor）。
- **通用事件外层结构**：
  - 非持久事件：
    ```json
    {
      "id": "evt_<hex>",
      "created": 1700000000000,
      "type": "<eventType>",
      "location": { "directory": "/abs/path" },
      "data": { ... }
    }
    ```
  - 持久态事件（OpenAPI 标明 `required` 包含 `durable` 的事件）：
    必须携带 `durable` 对象：
    ```json
    "durable": {
      "aggregateID": "<sessionID 或 projectID>",
      "seq": 1,
      "version": 1
    }
    ```
    其中 `seq` 为按 `aggregateID` 单调递增的非负整数（每个会话/聚合从 1 递增），`version` 固定为 `1`。

---

## 2. 逐事件映射对照表

### 2.1 Session 生命周期事件
| 内部触发源 | 2.6.6 V2Event `type` | `durable`? | `data` 必填字段 | 备注 |
| --- | --- | --- | --- | --- |
| `session.created` | `session.created` | **是** | `sessionID`, `projectID`, `location: { directory }`, **`slug`**, **`version`** | 可选：`subpath`, `parentID`, `title`, `agent`, `model`, `metadata`；`slug` 可用 sessionID 截断或 title slugify，`version` 用 `"2.6.6"` |
| 改名 | `session.renamed` | **是** | `sessionID`, `title` | 仅当 title 实际变化时发 |
| 归档 / 取消归档 | `session.archived` / `session.unarchived` | **是** | `sessionID` | 响应 `PATCH /api/session/:id` |
| 元数据更新 | `session.metadata.updated` | **是** | `sessionID`, `metadata` | 响应 `PATCH /api/session/:id` |
| 切换 Agent | `session.agent.selected` | **是** | `sessionID`, `agent` | 响应 `POST /api/session/:id/agent` |
| 切换模型 | `session.model.selected` | **是** | `sessionID`, `model: { id, providerID, variant? }` | 由现有 `model.changed` 翻译 |
| 标记已读 | `session.viewed` | 否 | `sessionID`, `time`（按 OpenAPI 核对） | 响应 `POST /api/session/:id/view` |
| Fork 会话 | `session.forked` | **是** | 按 OpenAPI `session.forked` schema | 响应 `POST /api/session/:id/fork` |
| 删除会话 | `session.deleted` | 否 | `sessionID` | 清理状态机中该会话缓存 |

### 2.2 执行与流式推理事件
| 内部触发源 | 2.6.6 V2Event `type` | `durable`? | `data` 必填字段 | 备注 |
| --- | --- | --- | --- | --- |
| `session.status` (`busy`) | `session.status` + 首次 `session.execution.started` | `execution.*`: 核对 OpenAPI | `sessionID`, (`status` for `session.status`) | 同一执行轮只发一次 `execution.started` |
| `session.idle` | 若当前 step 未结束先发 `usage.updated` + `step.ended`，再发 `session.execution.succeeded` + `session.idle` | 按 OpenAPI | `sessionID` | 结束后清理该会话活跃状态 |
| `abort` 中断 | `session.execution.interrupted` + `session.idle` | 按 OpenAPI | `sessionID` | 中止前必须将悬挂中的 running/pending tool 完结为 `tool.failed` |
| `session.error` | `session.step.failed`（若有活跃 step）+ `session.execution.failed` | `step.failed`: **是** | `sessionID`, `error`, (`assistantMessageID`, `finish`, `cost`, `tokens`) | 清理该会话活跃状态 |
| 新助手消息 `message.updated` | `session.step.started` | **是** | `sessionID`, `assistantMessageID`, `agent`, `model`, **`started`**（epoch ms） | **注意 2.6.6 新增必填 `started`** |
| 首次收到文本/思考 delta | `session.step.first-token`（可选增强） | 否 | `sessionID`, `assistantMessageID` | 帮助 Rune 计算首 token 延迟 |
| 助手消息流式推进 | `session.step.streamed` | **是** | `sessionID`, `assistantMessageID` | 每 step 最多一次 |
| 助手消息完成 | `session.usage.updated` + `session.step.ended` | `step.ended`: **是** | `sessionID`, `assistantMessageID`, `finish`, `cost`, `tokens` | `finish` 缺省 `"stop"` |
| `text` part 生命周期 | `session.text.started` → `delta` → `ended` | `started`/`ended`: 按 OpenAPI | `sessionID`, `assistantMessageID`, `ordinal`, (`delta`/`text`) | `ordinal` 按消息内按类型（text/reasoning 各自）从 0 编号 |
| `reasoning` part 生命周期 | `session.reasoning.started` → `delta` → `ended` | 同上 | 同上 | 同上 |
| `tool` part 生命周期 | `session.tool.input.started` → `input.delta` → `input.ended` → `session.tool.called` → `session.tool.success` / `session.tool.failed` | `called`/`success`/`failed`: **是** | `sessionID`, `assistantMessageID`, `id` (`callID`), `executed: false` 等 | 严禁重复发 `called` 或同时发 `success` 与 `failed` |

### 2.3 Compaction 与 Inbox（Steer / Queue）事件
| 内部触发源 | 2.6.6 V2Event `type` | `durable`? | `data` 必填字段 |
| --- | --- | --- | --- |
| 开始压缩 | `session.compaction.started` | **是** | `sessionID`, `reason` (`"manual" \| "auto"`), `inputID?` |
| 压缩流式摘要 | `session.compaction.delta` | 否 | `sessionID`, `delta` |
| 压缩完成 | `session.compaction.ended` | **是** | `sessionID`, `reason`, `text`, `cost?`, `tokens?` |
| 压缩失败 | `session.compaction.failed` | **是** | `sessionID`, `reason`, `error` |
| 忙碌插入入队 | `session.inbox.enqueued` | **是** | `sessionID`, `inboxID`, `item` (`Session.Inbox.Info`) |
| 队列消息被采纳 | `session.inbox.delivered` | **是** | `sessionID`, `inboxID` |
| 队列消息取消/改策略 | `session.inbox.cancelled` / `session.inbox.delivery.changed` | **是** | `sessionID`, `inboxID`, (`delivery`) |

### 2.4 Permission & Form（AskUser / Plan）事件
| 内部触发源 | 2.6.6 V2Event `type` | `durable`? | `data` 必填字段 |
| --- | --- | --- | --- |
| `permission.asked` | `permission.asked` | 否 | `id` (`^per`), `sessionID`, `action`, `resources`, `save?`, `metadata?` |
| `permission.replied` | `permission.replied` | 否 | `sessionID`, `requestID`, `reply` (`"once" \| "always" \| "reject"`) |
| `question.asked` | `form.created` | 否 | `form`: 完整 `Form.Info`（`id` 为 `^frm_`） |
| `question.replied` | `form.replied` | 否 | `id` (`^frm_`), `sessionID`, `answer` (`Form.Answer`) |
| `question.rejected` | `form.cancelled` | 否 | `id` (`^frm_`), `sessionID` |

### 2.5 工作区、Worktree 与 PTY 事件
| 触发模块 | 2.6.6 V2Event `type` | `durable`? | `data` 必填字段 |
| --- | --- | --- | --- |
| Track D (`worktree.ts`) | `worktree.updated` | 否 | `projectID` |
| Track D (`workspace-vcs.ts`) | `vcs.branch.updated` | 否 | `branch?` |
| Track D (`workspace-fs.ts`) | `filesystem.changed` | 否 | `file`, `event` (`"add" \| "change" \| "unlink"`) |
| Track E (`pty-manager.ts`) | `persistent-pty.added` / `persistent-pty.updated` | 否 | `sessionID`, `terminal` (`PersistentPty.Info`) |
| Track E (`pty-manager.ts`) | `persistent-pty.removed` | 否 | `sessionID`, `ptyID` |
| Track E (`pty-manager.ts`) | `pty.created` / `pty.updated` / `pty.exited` / `pty.deleted` | 否 | `info` 或 `id` (+ `exitCode`) |

---

## 3. 状态机不变式与防踩坑清单

1. **所有发出的 V2 事件都必须通过 OpenAPI `V2Event` 校验**：建议在测试模式下对每一帧 `translate()` 产出的对象跑 `ajv` 校验 `components.schemas.V2Event`。
2. **`durable` 序列号跨轮次连续**：不要在 `session.idle` 时重置该会话的 `seq` 计数器；只有 `session.deleted` 时才可以回收。
3. **Ordinal 对齐历史消息**：`session.text.*` 与 `session.reasoning.*` 的 `ordinal` 必须在每个 `assistantMessageID` 内按类型独立从 0 开始递增，与 `GET /api/session/:id/message` 返回的 `content` 数组顺序严格一致，否则 Rune 客户端在 resync 时会出现气泡重复或错位。
4. **Dangling Tool 清理**：在 `session.execution.interrupted`、`session.error` 或 `session.idle` 发生时，如果该会话状态机中仍有未 `ended` 的 tool，必须补发 `session.tool.failed`，避免 UI 卡片永远卡在 spinner 状态。
5. **V1/V2 互不干扰**：`AdapterServer.broadcast` 同时向 V1 订阅者（`/event`）和 V2 订阅者（`/api/event`）广播；只有 V2 新增的原生事件（如 `persistent-pty.*`、`worktree.updated`、`filesystem.changed`）通过 `emitV2Event` 仅发给 V2 订阅者。
