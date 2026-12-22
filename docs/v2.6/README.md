# OpenCode V2.6 + Rune Desktop 2.6.6 适配规划与交接包

本目录包含将 `openchamber-droid-connector` 增量升级以支持 **OpenCode V2.6 API** 及 **OpenCode Desktop 2.6.6（Rune 原生框架）** 的完整设计文档、接口契约与多 Agent 并行开发交接指南。

## 1. 项目目标与范围

在**保留现有 V1（OpenChamber 1.24.x）兼容能力**的前提下，升级并补全 V2.6 协议层，使 OpenCode Desktop 2.6.6+（Rune 原生客户端）能够把 Factory Droid 作为完整后端使用，覆盖：

- **核心对话闭环**：鉴权、Bootstrap、会话 CRUD/分页/归档/搜索、流式文本与思考、工具调用（含 PTC `script_only` 与子智能体汇报）、模型与推理强度切换、中断、Agent（`build`/`plan`）切换。
- **交互与高阶会话能力**：权限询问（Permission）、提问与计划审批（Form，承接 Droid `AskUser` 与 Spec/Plan 模式）、Fork、Compact、忙碌中途插入（Steer / Inbox）、附件与 Blob。
- **工作区与桌面常用能力**：文件系统浏览与搜索（`/api/fs/*`）、Git 状态与 Diff（`/api/vcs/*`）、**Git Worktree 管理（`/api/worktree*`）**、**内置终端 PTY / Persistent-PTY（REST + WebSocket）**、上下文用量与 Factory 配额面板（`/api/experimental/usage/limits`）。

## 2. 工作仓库说明

- 当前工作目录：`/home/guqiaomu/文档/Projects/OpenCode/oc_rune_droid`
- 本仓库基于本地正在使用的 `/home/guqiaomu/文档/Projects/OpenCode/openchamber-droid-connector`（commit `fd97f13`）完整复制建立，**不会触碰原运行目录**。
- Git 配置保留原仓库 `main` 分支及远端 `origin = https://github.com/gqm321/openchamber-droid-connector.git`；完成后可直接作为增量更新提交并推送至原 GitHub 仓库（开发过程中无需频繁同步远端）。
- 工作目录中保留的本地大文件与解压产物已通过 `.git/info/exclude` 排除，避免误提交：
  - `opencode-desktop-linux-x86_64.AppImage`（OpenCode Desktop 2.6.6 原版 AppImage）
  - `squashfs-root/`（已解压目录，内含 Rune 客户端 `usr/bin/opencode` 与服务端 `usr/share/opencode/opencode-cli`）

## 3. 文档导航

| 文件 | 作用 | 目标读者 |
| --- | --- | --- |
| `docs/v2.6/opencode-2.6.6-openapi.json` | 从 `opencode-cli v2.6.6` 实测提取的官方 OpenAPI 3.1.0 规范（595 KB，175 路径，105 SSE 事件，648 Schema），**唯一事实来源** | 所有 Agent、契约测试 |
| `docs/v2.6/ARCHITECTURE.md` | 总体架构、Rune 原生端严格性约束、`src/v2/` 模块拆分、共享接口、依赖选型与降级边界 | 架构调度者、所有编码 Agent |
| `docs/v2.6/API-CONTRACT.md` | 逐端点精确映射手册（Bootstrap、Session、Permission、Form、Blob、FS、VCS、Worktree、PTY/WS、Usage），标明相对现有代码的差异 | Track A/C/D/E Agent |
| `docs/v2.6/SSE-EVENTS.md` | `/api/event` 帧格式、心跳、`durable` 语义与逐事件字段对照表、状态机规则 | Track B 及各发事件模块 Agent |
| `docs/v2.6/TASKS-PARALLEL.md` | 多 Agent 并行开发编排方案、Phase 0/1/2 任务卡、文件独占清单、验收标准 | 编排者 / 各 Harness 编码 Agent |
| `docs/v2.6/RUNE-TESTING.md` | Rune Desktop 2.6.6 启动连接命令、抓包对比方法、端到端功能验收清单与排障手册 | Phase 2 集成 Agent、人工验收 |

## 4. 推荐开发编排流程

```
Phase 0 (单 Agent，先合入)
  └─ 安装依赖 + 建立 src/v2/ 骨架与共享接口 + OpenAPI 契约测试基座
        │
        ├──▶ Track A: Auth + Bootstrap + Session/Message 路由
        ├──▶ Track B: V2.6 SSE 事件状态机 (V2EventTranslator)
        ├──▶ Track C: Permission + Form (AskUser/Plan) + 附件/Blob
        ├──▶ Track D: FS + VCS + Worktree + Context Usage / Quota
        └──▶ Track E: 终端 PTY & Persistent-PTY (node-pty + WebSocket)
        │
        ▼
Phase 2 (单 Agent 集成验收)
  └─ 接入 server.ts / cli.ts + 补少量 SessionManager 钩子 + 全量契约测试 + Rune 2.6.6 真机联调
```

开始实施前，请每个 Agent 先阅读 `ARCHITECTURE.md` 中与自身 Track 相关的接口约定，再严格按照 `TASKS-PARALLEL.md` 中的文件边界执行。
