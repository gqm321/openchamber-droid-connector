# openchamber-droid-connector

**English** | [简体中文](README.zh-CN.md)

An OpenCode-API-compatible adapter that lets [OpenChamber](https://github.com/btriapitsyn/openchamber) and **OpenCode Desktop 2.6.6 (Rune)** use [Factory Droid](https://factory.ai) as their backend.

The adapter emulates OpenCode's HTTP + SSE service (plus WebSocket for the built-in terminal) and drives `droid` through the official `@factory/droid-sdk`. One server speaks two client profiles:

- **V1 API** - OpenChamber 1.24.x, which launches the adapter via `settings.opencodeBinary` as if it were `opencode serve`.
- **V2.6 API** - OpenCode Desktop 2.6.6, the Rust-native **Rune** client: Basic Auth, bootstrap/catalog, session CRUD and streaming, permission and form bridges, attachments/blobs, filesystem/VCS/worktree endpoints, context usage and Factory quota, and persistent PTY over WebSocket.

Adapted from [qingzhu521/openchamber-pi-connector](https://github.com/qingzhu521/openchamber-pi-connector) (MIT), with the backend changed from pi to Droid.

## Requirements

- Platform: the V1 (OpenChamber 1.24.x) path is cross-platform - Linux, macOS or Windows (use `bin/opencode-droid.cmd` on Windows). The V2.6 (Rune 2.6.6) path runs on Linux and Windows; macOS is untested.
- Node 22+
- `droid` installed, plus a **Factory API key**. `@factory/droid-sdk` cannot read the `droid` CLI login, so a key is required, one of:
  - environment variable `FACTORY_API_KEY`
  - key file `~/.config/openchamber-droid-connector/api-key` (path overridable with `OCDROID_KEY_FILE`); `bin/opencode-droid` reads it at startup
- V1: OpenChamber 1.24.x (`@openchamber/web@1.24.2` is what we test against; the last 1.x release)
- V2.6: OpenCode Desktop 2.6.6 (Rune) or another client speaking the same API

## Install

```bash
npm install        # also compiles dist/
mkdir -p ~/.config/openchamber-droid-connector
printf '%s' 'fk-...' > ~/.config/openchamber-droid-connector/api-key && chmod 600 ~/.config/openchamber-droid-connector/api-key
```

`bin/opencode-droid` prefers the compiled `dist/cli.js` (faster startup). When `dist/` is missing, or a file in `src/` is newer, it falls back to running the sources with `tsx`, so a `git pull` without rebuilding never runs stale code. `bin\opencode-droid.cmd` on Windows runs `dist/` whenever it exists, so rebuild after a pull.

## Connecting OpenChamber 1.24.x (V1 API)

```bash
# OpenChamber settings.json:
#   { "opencodeBinary": "/absolute/path/bin/opencode-droid" }
# or set OPENCODE_BINARY
OPENCHAMBER_DATA_DIR=~/.config/openchamber-droid openchamber --port 3901
```

## Connecting OpenCode Desktop 2.6.6 (V2.6 API)

> On Linux the bundled Rune build is `squashfs-root/AppRun`; on Windows use an installed OpenCode Desktop with the [Windows launcher](#one-click-launcher-windows). macOS is untested.

Start the adapter. Basic Auth is enforced whenever `OPENCODE_SERVER_PASSWORD` is set; Rune's username is `opencode`:

```bash
export OPENCODE_SERVER_PASSWORD="dev-local-password"
bin/opencode-droid serve --hostname 127.0.0.1 --port 4096 --directory /path/to/workspace
```

Then point Rune at it:

```bash
OPENCODE_NO_LOCAL_SERVER=1 \
OPENCODE_SERVER_URL="http://127.0.0.1:4096" \
OPENCODE_SERVER_PASSWORD="dev-local-password" \
./squashfs-root/AppRun
```

You can also add the server in the Rune UI (**Add server**) with the URL and password. `opencode-droid --version` reports `opencode v2.6.6` so the desktop client's compatibility check passes (override with `OCDROID_CLI_VERSION`).

### One-click launcher (Linux, bundled Rune)

When the extracted Rune build is present in this repository:

```bash
npm run build
bin/launch-opencode-rune-droid.sh
```

The script starts the adapter, generates a Basic Auth password once per profile (kept in `<profile>/.server-password`, mode 0600, never printed), waits for `/api/info`, then launches Rune with an isolated profile (via Rune's own `RUNE_DIRS_ROOT`, so programs Rune opens, such as the browser, keep the user's configuration); the adapter is stopped when Rune exits. It refuses to launch while another Rune instance for the same profile is running, and reuses an adapter already listening on the same address with the profile's password. The current directory is the default workspace and `127.0.0.1:4096` the default server address.

```bash
# choose workspace, port or Rune executable
OCDROID_DIRECTORY=/path/to/project OCDROID_PORT=4100 \
RUNE_APP=/path/to/AppRun bin/launch-opencode-rune-droid.sh

# all environment switches
bin/launch-opencode-rune-droid.sh --help
```

The script targets Linux `squashfs-root/AppRun`; on Windows use the launcher below.

### One-click launcher (Windows)

With OpenCode Desktop installed, run `bin\launch-rune-droid.cmd` (from a terminal or by double-clicking it):

```bat
set OCDROID_DIRECTORY=D:\path\to\project
bin\launch-rune-droid.cmd
```

It finds the desktop through the `opencode://` registration or `%LOCALAPPDATA%\Programs\ai.opencode.desktop` (override with `RUNE_APP`), advertises the desktop's own version, keeps its profile in `%USERPROFILE%\.local\state\opencode-rune-droid`, and stops the adapter when the desktop exits. Close any running OpenCode Desktop first. The workspace defaults to the current directory. `bin/launch-rune-droid.sh` starts the same launcher on other systems.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `OCDROID_MODEL` | Default model; falls back to `sessionDefaultSettings.model` in `~/.factory/settings.json` |
| `OCDROID_AUTONOMY` | Droid autonomy level override (`off`, `low`, `medium`, `high`); unset inherits Droid's `settings.json` default |
| `OCDROID_AGENT` | Exposed agent name, default `build` |
| `OCDROID_TOOL_MODE` | Droid tool execution mode: `direct_only` by default; set `script_only` to enable Programmatic Tool Calling (see below) |
| `OCDROID_STATE_DIR` | Adapter state directory (archive markers, model memory, saved approval rules), default `~/.config/openchamber-droid-connector` |
| `OCDROID_KEY_FILE` | File holding the Factory API key, default `~/.config/openchamber-droid-connector/api-key` |
| `OCDROID_DEBUG` | Set to `1` to log every HTTP request (method, URL, status, duration, list sizes) |
| `OCDROID_DEBUG_LOG` | Log file for the above, default `openchamber-droid-debug.log` in the system temp directory |
| `OCDROID_DEBUG_BODY` | Set to `1` to also log V2.6 request bodies (may contain message text) |
| `OCDROID_DEBUG_NOTIFICATIONS` | File path; appends every raw Droid notification (type, id, turn state at the time) for diagnosing "some output did not stream" |
| `OCDROID_PLUGINS` | Set to `0` to skip loading plugin tools from `OPENCODE_CONFIG_CONTENT` |
| `OCDROID_CLIENT_MCP` | Set to `0` to disable the OpenCode Desktop `client-mcp` bridge (desktop browser and settings tools) |
| `OCDROID_PRELOAD_TOOLS` | Comma/space separated tools to preload (e.g. `mcp:niubash`) so the first turn can call them without `ToolSearch`; failures are logged and degrade (set `OCDROID_PRELOAD_STRICT=1` to error instead). On Windows, defaults to `mcp:niubash` when unset |
| `OCDROID_DISABLED_TOOLS` | Comma/space separated tools to disable (e.g. `Execute`) |
| `OCDROID_ENV_FILE` | Optional `KEY=VALUE` env file, default `~/.config/openchamber-droid-connector/env` (does not override already-set variables; handy for desktop launches) |
| `OCDROID_SYSTEM_APPEND` | Text appended to new-session system prompts; by default asks Droid to answer in the user's language (AskUser questions/options and plan bodies included). Empty string disables it. New sessions only: the Droid SDK cannot set a system prompt when resuming |
| `OCDROID_V2_VERSION` | Version advertised by `/api/info`, default `2.6.6` |
| `OCDROID_CLI_VERSION` | Version reported by `--version`, default `2.6.6` |
| `OCDROID_WORKTREE_DIR` | Where V2.6 worktrees are created, default `~/.local/share/opencode-droid/worktrees` |
| `OCDROID_PTY_KEEPALIVE_MS` | Overrides the WebSocket keepalive cadence for the terminal (default 20 s; mainly a test hook) |
| `OPENCODE_SERVER_PASSWORD` | When set, V2.6 requests must use HTTP Basic Auth (`opencode:<password>`). Unset means no auth, which is logged at startup |

## Command approvals (niubash)

For shell commands run through the niubash MCP server (`niu_exec`), **Always allow** saves command-level rules per project in `permissions-saved.json` under `OCDROID_STATE_DIR`. A later command is approved without a prompt only when saved rules cover every part of it.

- A `name *` rule is offered only for a fixed list of commands (such as `ls`, `grep`, `git status`, `gh pr view`). Interpreters, wrappers, unknown tools and env-prefixed commands are remembered as exact text.
- `git`, `find`, `sort` and other listed commands whose flags matter are also remembered as exact text when a flag writes files or runs a program, or when an argument contains `$`, `{` or an unquoted `*`, `?` or `[`.
- Substitutions, heredocs and other constructs the adapter cannot parse reliably are never auto-approved or saved.
- Rules saved by earlier versions are checked the same way, so broad ones such as `python *` no longer apply.
- Sandbox and Droid Shield violations always prompt.

This reduces prompts; it is not a security boundary. Rules look at the command text, not the directory it runs in: `cd other-repo && git status` is approved by `cd *` plus `git status *`, and that repository's git config can run programs.

If your niubash MCP server ships a `PreToolUse` hook that approves calls, Droid only asks the adapter about the calls the hook does not approve.

## Programmatic Tool Calling (`script_only`)

By default the adapter lets Droid call tools one by one (`direct_only`). With `OCDROID_TOOL_MODE=script_only`, Droid writes a turn's tool calls as one JavaScript program and runs it through its `Script` tool, allowing parallel calls, loops and conditions.

```bash
# in the script that starts OpenChamber/Rune (the adapter inherits its environment)
export OCDROID_TOOL_MODE=script_only
```

You can also put `OCDROID_TOOL_MODE=script_only` in the env file (`OCDROID_ENV_FILE`).

Restart the desktop client afterwards. The mode is fixed when a session is created, so existing sessions keep the one they started with.

In `script_only`, Droid asks for approval before a `PreToolUse` hook sees a tool call made inside the script, so a hook cannot pre-approve those calls.

What you see in the UI:

- Execute, Read, Edit and friends called from the script still show up as their own tool cards, and permission prompts belong to the matching card; the `Script` wrapper itself is hidden by default.
- A `script` card appears only when the wrapper fails without any inner calls (pure JS computation).
- Script source and `console.log` output are not visible in the UI yet; history restore after a restart matches live display.

To confirm it is active (Linux):

```bash
# the first check only sees variables set at launch, not ones from the env file
tr '\0' '\n' < /proc/<adapter pid>/environ | grep OCDROID_TOOL_MODE
# "name":"Script" plus inner calls carrying script_execution means PTC happened
grep -c script_execution ~/.factory/sessions/<dir>/<session>.jsonl
```

## Subagents and cheaper models

Droid's `Task` tool starts subagents (built-in `explorer`, `worker`, or custom droids). Under the adapter they run in the background, and Droid automatically opens a turn to report once they finish; that turn displays normally (busy/idle, streamed text, tool cards). Background commands (`Execute` fire-and-forget) and report turns after background scripts behave the same way; while a background script runs, nested tool calls do not make the session busy.

Which model a subagent uses can only be set by configuration; a `Task` call cannot override it:

- **By tier**: set `subagentModelSettings` in `~/.factory/settings.json`. `explorer` uses the light tier and `worker` the medium tier; otherwise they inherit the main model.
  ```json
  { "subagentModelSettings": { "lightModel": "claude-haiku-5-5", "lightReasoningEffort": "low" } }
  ```
- **By custom droid**: create a file in `~/.factory/droids/*.md` (or `.factory/droids/` in the project) with `model:` in the frontmatter; an explicit model wins over the tier.
  ```markdown
  ---
  name: haiku-helper
  description: Simple, cheap tasks
  model: claude-haiku-5-5
  tools: read-only
  ---
  Do the task you are given, concisely.
  ```
  Then name it in the prompt: "use the haiku-helper subagent to look up xx". Model ids are in the model picker or the `droid` model list.

Both approaches are verified under the adapter (`direct_only` and `script_only`): the `model` field in the sub-session's `~/.factory/sessions/<dir>/<subsession id>.settings.json` is the model actually used.

## Supported

- Session create/list/rename/archive/delete; sessions come from `~/.factory/sessions`, history and tool parts survive restarts, and old sessions can continue
- Streaming text, reasoning, tool calls (Execute→bash, Read, Create→write, Edit, Grep, Glob, ...)
- Permission prompts: `permission.asked` → `POST /permission/{id}/reply` (once / always / reject)
- Droid `AskUser` renders as an OpenChamber/Rune question card (single choice, multiple choice, custom input); answers go back to Droid, dismissing the card cancels
- Plan mode: the `plan` agent maps to Droid's spec mode. When Droid submits a plan it appears as a "Plan approval" card with execution choices (step-by-step / auto-run low, medium, high risk / keep editing); switching back to `build` returns to normal mode
- OpenChamber's own tools (`openchamber`: projects/sessions/schedules; `openchamber_web`: built-in browser panel). The adapter reads local plugin files from `OPENCODE_CONFIG_CONTENT` and exposes their tools to Droid as MCP tools, passing the session directory. Droid asks permission for these by default (shown as `mcp`), with an optional "always allow". Only local plugin files (`file://` or absolute paths) are supported, not npm package names; `OCDROID_PLUGINS=0` disables it
- Report turns that Droid starts on its own after subagents, background commands or background scripts finish (see above)
- Mid-turn steer: messages sent while the agent is busy are queued in Droid and merged into the current turn before its next model call, without waiting for the turn to end; the UI shows the user message first, then a new assistant message with the reply. This uses the Droid SDK session's internal client (non-public API); on failure it falls back to sending after the current turn (up to 15 s). Messages sent after Stop during compaction are not inserted; queued messages are dropped by Droid on stop and must be resent
- Model switching (including reasoning effort), interrupt; the model list carries context length, reasoning effort and modality info
- Context usage from Droid's latest model call token counts
- `/compact`: compacts the context; Droid's own automatic compaction streams live too. The summary is a collapsible `compact` card and consistent after a restart
- Droid `TodoWrite` renders as the todo list and survives a restart
- Fork: `POST /session/{id}/fork` (`/btw` and "fork from here"). With a `messageID` the new session contains only the conversation before that message (like OpenCode), truncated via Droid rewind without touching workspace files; for an assistant message the whole turn is kept. Without `messageID` the entire conversation is copied
- Attachments: images (png/jpeg/gif/webp), PDFs and text files go straight to Droid; other types are stored in a temp directory with the path given to the model. User messages echo attachments and restore them from history (Droid does not keep image file names, so they are not shown after restore)
- **V2.6 API** for Rune 2.6.6: Basic Auth, `/api/info` (with `capabilities.persistentPty`), location/config/project/provider/model/agent/command/skill/mcp/plugin bootstrap, session list/create/get/patch/delete, prompt/message/fork/compact/interrupt/agent/model/view/inbox, strict serializers with ID prefixes (`ses`, `msg_`, `frm_`, `per_`, `pty`), SSE event stream with monotonic `durable.seq`, permission and form bridges, blob upload/download, filesystem browse/find/read/write/watch, Git status/diff, worktree list/create/remove, context usage and Factory 5h/weekly/monthly quota, and persistent PTY (REST + WebSocket, `input_protocol` 0/1)

## Known gaps

- revert (undo/redo), share and file diff are stubs (diff returns 501). Droid rewind can only produce a new session, not "redo" in place, so use fork when you need to go back (files are not restored)
- Plan approval does not offer "execute in a new session"
- `script_only` hides script source and `console.log` output (needs a front-end patch)
- A subagent's own work (its sub-session) is invisible; only the `Task` card and the final report show
- Attachments are handled on the V1 interface only (OpenChamber 1.24.x); the v2 `/prompt` interface does not process them
- `/btw` sessions are isolated per side: Factory Droid / Factory App's own hidden `/btw` sessions (`~/.factory/sessions/btw/` or marked `btw-fork` / `btwSource`) are filtered out of the OpenChamber sidebar; `/btw` sessions created on the OpenChamber side are ordinary forks hidden by client metadata and still appear as normal sessions (titled `btw: ...`) in the Factory App sidebar
- Only tested with OpenChamber 1.24.x, not 2.x
- V2.6 endpoints outside Droid's abilities degrade deterministically: revert → 501, remote machines / push notifications / automations / cloud artifacts / voice / media generation / browser tunnel → empty list or 501, persistent PTY handoff → `{ handoff: null }`, V1 migration → already done, feature flags → empty map

## Testing

V1 smoke tests need a real `droid` and API key; V2.6 contract tests run against the official OpenAPI document.

```bash
npm run smoke              # 33 checks
npm run v2-smoke           # 44 checks
npm run permission-smoke   # 14 checks
npm run question-smoke     # 19 checks: AskUser and plan mode
npm run plugin-smoke       # 8 checks: OpenChamber-style plugin tools
npm run subagent-smoke     # 13 checks: subagents, background commands/scripts, custom droid models, AskUser language
npm run fork-smoke         # 17 checks: fork from any message
npm run steer-smoke        # 17 checks: mid-turn messages
npm run typecheck

# Approval rules and capability mapping (no droid needed)
npx tsx contrib/shell-rules.test.ts
npx tsx contrib/permission-store.test.ts
npx tsx contrib/permission-granularity.test.ts
npx tsx contrib/capabilities.test.ts
npx tsx contrib/client-mcp.test.ts
npx tsx contrib/droid-map-mcp.test.ts

# V2.6 contract and integration tests (no droid needed)
npm run v26-contract
npx tsx contrib/v26-track-a.test.ts   # bootstrap + session routes
npx tsx contrib/v26-track-b.test.ts   # SSE event state machine
npx tsx contrib/v26-track-c.test.ts   # permission + form + blob
npx tsx contrib/v26-track-d.test.ts   # fs + vcs + worktree + usage
npx tsx contrib/v26-track-e.test.ts   # PTY + WebSocket
npx tsx contrib/v26-e2e-smoke.ts      # assembled 2.6.6 server, end to end
```

On Windows, `v26-track-d` creates symlinks and fails with `EPERM` unless Developer Mode or an elevated shell allows that.

## Documentation

- `docs/v2.6/README.md` - V2.6 upgrade plan and handoff package
- `docs/v2.6/ARCHITECTURE.md` - architecture, Rune strictness constraints, `src/v2/` layout
- `docs/v2.6/API-CONTRACT.md` - endpoint-by-endpoint mapping
- `docs/v2.6/SSE-EVENTS.md` - `/api/event` frames and state machine
- `docs/v2.6/RUNE-TESTING.md` - Rune 2.6.6 setup, comparison and acceptance checklist
- `docs/v2.6/MAINTENANCE.md`, `docs/v2.6/TASKS-PARALLEL.md` - maintenance guide and parallel task plan
- `docs/v2.6/opencode-2.6.6-openapi.json` - official OpenAPI 3.1.0 spec (single source of truth)
- `docs/api-surface.md`, `docs/architecture.md` - V1 API surface and architecture notes

## License

MIT
