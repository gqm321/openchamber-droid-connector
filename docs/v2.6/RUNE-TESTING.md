# Rune Desktop 2.6.6 真机联调与验收手册

本手册用于 Phase 2 集成 Agent 及人工验收阶段，指导如何用当前工作目录里已解压的 **OpenCode Desktop 2.6.6（Rune 原生版）** 连接 Droid 适配器进行真实端到端联调与排障。

---

## 1. 环境准备

工作目录：`/home/guqiaomu/文档/Projects/OpenCode/oc_rune_droid`

已就绪资产：
- 原版 AppImage：`./opencode-desktop-linux-x86_64.AppImage`
- 解压后的 Rune 客户端：`./squashfs-root/AppRun`（软链至 `usr/bin/opencode`）
- 解压后的官方参考服务端：`./squashfs-root/usr/share/opencode/opencode-cli`（v2.6.6）
- 提取好的官方 OpenAPI 规范：`./docs/v2.6/opencode-2.6.6-openapi.json`

---

## 2. 启动方式（外部 Server 直连模式，推荐）

### 终端 1：启动 Droid 适配器（开启调试日志）
```bash
cd /home/guqiaomu/文档/Projects/OpenCode/oc_rune_droid
export OPENCODE_SERVER_PASSWORD="dev-local-password"
export OCDROID_DEBUG=1
export OCDROID_DEBUG_LOG="/tmp/oc-rune-droid-http.log"
./bin/opencode-droid serve --hostname 127.0.0.1 --port 4096
```

### 终端 2：启动 Rune Desktop 2.6.6 并指向适配器
```bash
cd /home/guqiaomu/文档/Projects/OpenCode/oc_rune_droid
OPENCODE_NO_LOCAL_SERVER=1 \
OPENCODE_SERVER_URL="http://127.0.0.1:4096" \
OPENCODE_SERVER_PASSWORD="dev-local-password" \
./squashfs-root/AppRun
```
> 若启动后进入服务器管理页未自动选中，可在 UI 点击 **Add server**，填写地址 `http://127.0.0.1:4096` 与密码 `dev-local-password`。
> 建议测试时用 Rune 自带的 `RUNE_DIRS_ROOT` 隔离配置（例如 `RUNE_DIRS_ROOT=/tmp/rune-test-profile ./squashfs-root/AppRun`），避免污染个人桌面端配置；该模式下自动更新也会关闭（App 内显示 isolated run）。
> 不要用 `XDG_CONFIG_HOME` / `XDG_DATA_HOME` 等 XDG 变量重定向：Rune 打开外部链接时启动的 Edge 等子进程会继承这套环境，浏览器会以全新 profile 启动，看不到当前用户的收藏、登录等配置。

---

## 3. 排障利器：与官方 `opencode-cli 2.6.6` 逐字段对比

如果 Rune 客户端在某个接口报反序列化失败、空白或弹窗错误，可用以下方法 1 分钟定位差异：

1. 查看 `/tmp/oc-rune-droid-http.log`，找到报错前最后几个 HTTP 请求（URL、状态码、耗时）。
2. 在独立端口启动官方 `opencode-cli 2.6.6` 作为“标准答案对照机”：
   ```bash
   TMPD=$(mktemp -d)
   XDG_CONFIG_HOME="$TMPD/c" XDG_DATA_HOME="$TMPD/d" XDG_STATE_HOME="$TMPD/s" \
   OPENCODE_SERVER_PASSWORD="ref" \
   ./squashfs-root/usr/share/opencode/opencode-cli serve --hostname 127.0.0.1 --port 14099
   ```
3. 用 `curl` 对比同一接口的 JSON 结构：
   ```bash
   curl -sS -u "opencode:ref" "http://127.0.0.1:14099/api/..." | jq .
   curl -sS -u "opencode:dev-local-password" "http://127.0.0.1:4096/api/..." | jq .
   ```
4. 对照 `docs/v2.6/opencode-2.6.6-openapi.json` 中对应 Schema 的 `required` 与 `additionalProperties: false` 检查多余或缺失字段。

---

## 4. 端到端功能验收清单

每项均需在 Rune Desktop 2.6.6 界面上实测确认无控制台报错与 UI 异常：

### 基础连接与会话
- [ ] Rune 启动并成功连接 `http://127.0.0.1:4096`（Basic Auth 通过，无版本不兼容提示）
- [ ] 打开项目目录，侧边栏正确加载历史会话（含从 `~/.factory/sessions` 恢复的会话，ID 均符合 `^ses`）
- [ ] 搜索、筛选已归档/未归档会话、重命名、归档/取消归档、删除会话均实时更新
- [ ] 模型选择器展示 Droid 模型列表与推理强度（variants），默认模型准确，切换模型生效

### 对话、工具与高阶会话
- [ ] 发送消息后实时流式输出思考（reasoning）与正文（text），结束后切换为空闲
- [ ] 工具调用（Read/Edit/Execute/Grep 等）从 streaming → running → completed/error 正常渲染，刷新或重启后历史卡片一致
- [ ] 中途点击停止（Interrupt）立即中止并正确收尾悬挂工具卡片
- [ ] 忙碌时发送第二条消息（Steer/Queue），Inbox 状态更新并被 Droid 正常采纳
- [ ] 执行 `/compact`（或手动触发压缩），界面显示压缩状态与摘要，重启后历史一致
- [ ] 从指定历史消息 Fork 新会话，新会话仅包含该消息之前的对话

### 交互桥接与附件
- [ ] 触发低自主权限操作时，Rune 弹出权限审批卡片，点击 Once / Always / Reject 均可正确继续或拒绝
- [ ] 触发 Droid `AskUser`（单选、多选、自定义输入），Rune 渲染 Form 卡片，提交或取消后 Droid 正确收到回答
- [ ] 切换 Agent 至 `plan`（Spec 模式），Droid 提交计划后弹出计划审批 Form，批准后自动切换执行
- [ ] 拖拽或选择图片/PDF/文本附件发送，Droid 能读取到附件内容，用户消息正确回显

### 工作区、Worktree、终端 PTY 与用量（重点）
- [ ] 文件树浏览、搜索与文件内容预览正常，尝试访问工作区外路径被拒绝（403）
- [ ] Review / Git 面板正确显示当前分支、改动文件列表与 unified diff
- [ ] **Worktree**：创建新 Worktree、在工作树列表看到新项、在 Worktree 目录中新建会话并对话、删除 Worktree 后列表刷新
- [ ] **终端 PTY**：在会话中打开内置终端、输入命令（如 `ls` / `vim` / `top`）正常交互、拖拽窗口改变尺寸（`input_protocol=1` resize）排版正常、切换会话再切回终端历史与实时流不丢失、关闭终端标签正确回收进程
- [ ] 用量弹窗与上下文用量面板正常显示上下文占比与 Factory 5h / weekly / monthly 配额

---

## 5. 可选：本地 Sidecar 一键启动包装（Phase 2 之后按需补充）

当上述外部 Server 模式全部验收稳定后，若希望直接双击 Rune 桌面端图标自动使用 Droid 后端，可补充以下接入方式之一：
1. 编写一个启动脚本 `bin/launch-opencode-rune-droid.sh`：先在随机/固定端口以后台启动 `bin/opencode-droid serve`（自动生成临时 `OPENCODE_SERVER_PASSWORD`），待 `/api/info` 就绪后再拉起 `OPENCODE_NO_LOCAL_SERVER=1 OPENCODE_SERVER_URL=... OPENCODE_SERVER_PASSWORD=... ./squashfs-root/AppRun`，桌面端退出时 `trap` 清理适配器进程（**最推荐，零侵入且安全**）。
2. 或按 Rune 桌面端本地服务发现约定，提供兼容 `opencode serve --service` 的包装器并维护 `~/.config/opencode/service.json`。
