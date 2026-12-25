/**
 * Session registry: one OpenCode session maps to one Droid session, driven
 * through the official @factory/droid-sdk (a `droid exec` stream-jsonrpc
 * subprocess per live session). Also owns the Droid-stream to OpenCode-event
 * translation.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import {
  AutonomyLevel,
  QueuePlacement,
  ToolConfirmationOutcome,
  type CreateSessionOptions,
  type DroidMcpServerConfig,
  type DroidSession,
  type RequestPermissionHandlerResult,
} from "@factory/droid-sdk/node";
import { getDaemon } from "./daemon.js";
import { buildPluginServer, loadPluginTools } from "./plugins.js";
import { PROVIDER_ID } from "./catalog.js";
import { prepareAttachments, type Attachment, type PreparedAttachments } from "./attachments.js";
import { PLAN_AGENT, getAgentName } from "./agent-name.js";
import { COMPACTED_FALLBACK_TEXT, userMessageDroidIds, compactionMessages, compactionToolPart, completeCompactionPart, formatToolOutput, isNiubashExecTool, latestCompactionSummary, mapTool, outerScriptId, parseDroidSessionFile, questionsOf, resultText, todosOfPart, toolMetadata } from "./droid-map.js";
import { matchesSavedCommand, splitShellCommands, suggestSavePatterns } from "./shell-rules.js";
import type { PermissionStore } from "./permission-store.js";
import {
  droidIdFor,
  droidSessionsMtime,
  findSessionFile,
  ocIdFor,
  removeDroidSessionFiles,
  samePath,
  scanAllDroidSessions,
  scanDroidSessions,
  lastCallUsage,
  readLastCallUsage,
  readThinkingUsage,
  scanSessionFile,
  SessionStore,
  type LastCallUsage,
  type PersistedPendingDelivery,
  type ScannedSession,
} from "./session-store.js";
import type {
  OCAssistantMessage,
  OCEvent,
  OCMessageWithParts,
  OCModelRef,
  OCPart,
  OCPermissionRequest,
  OCQuestionInfo,
  OCQuestionRequest,
  OCReasoningPart,
  OCSession,
  OCSessionStatus,
  OCTextPart,
  OCTodo,
  OCToolPart,
  OCUserMessage,
} from "./types.js";

export const ADAPTER_VERSION = "0.1.0";

type Json = Record<string, unknown>;

const SCRIPT_TOOL = "Script";

/**
 * Ids of the messages Droid injects when background work ends (a sub-agent
 * `task-completion:`, a background `execute-completion:` or `script-completion:`);
 * each starts a turn of its own that reports on the result.
 */
const BACKGROUND_COMPLETION = /^(?:task|execute|script)-completion:/;

/** Outcomes a handler may return without an edited spec (ProceedEdit needs one). */
type Outcome = Extract<RequestPermissionHandlerResult, string>;

let lastIdTime = 0;
let lastIdSeq = 0;

/**
 * Lexicographically monotonic ids (matching OpenCode's ascending id convention)
 * so OpenChamber's `(time.created, id)` sort keeps same-millisecond messages in
 * creation order.
 */
function id(prefix: string): string {
  const now = Date.now();
  if (now > lastIdTime) {
    lastIdTime = now;
    lastIdSeq = 0;
  } else {
    lastIdSeq += 1;
    if (lastIdSeq > 0xffff) {
      lastIdTime += 1;
      lastIdSeq = 0;
    }
  }
  const ts = lastIdTime.toString(16).padStart(12, "0");
  const seq = lastIdSeq.toString(16).padStart(4, "0");
  const rand = randomBytes(8).toString("hex");
  return `${prefix}_${ts}${seq}${rand}`;
}

/**
 * A turn Droid starts by itself is not part of the SDK stream, only of the raw
 * notifications. Map those onto the stream event shapes the turn code reads.
 */
function notificationToEvent(n: Json): Json | undefined {
  switch (n.type) {
    case "assistant_text_delta":
    case "thinking_text_delta":
      return { ...n, text: n.textDelta };
    case "assistant_text_complete":
    case "thinking_text_complete":
    case "tool_result":
      return n;
    case "tool_call": {
      const use = n.toolUse as Json | undefined;
      if (use === undefined) return undefined;
      const input = (use.input ?? {}) as Json;
      // Notifications repeat the call while its arguments stream in.
      return Object.keys(input).length > 0 ? { type: "tool_call", toolUseId: use.id, name: use.name, input } : { type: "tool_call_delta", toolUse: use };
    }
    case "create_message": {
      const message = n.message as Json | undefined;
      return message?.role === "assistant" ? { type: "assistant", message } : undefined;
    }
    default:
      return undefined;
  }
}

/** `OCDROID_DEBUG_NOTIFICATIONS=<file>` logs every raw Droid notification with the adapter's turn state. */
function traceNotification(s: ManagedSession, inner: Json): void {
  const file = process.env.OCDROID_DEBUG_NOTIFICATIONS;
  if (file === undefined || file === "" || inner.type === "session_token_usage_changed") return;
  const message = inner.message as Json | undefined;
  const id = message?.id ?? inner.turnId ?? (inner.toolUse as Json | undefined)?.id ?? inner.toolUseId ?? inner.newState;
  try {
    appendFileSync(
      file,
      `${new Date().toISOString()} ${s.info.id} ${String(inner.type)} ${typeof id === "string" ? id : ""} ${typeof message?.role === "string" ? message.role : ""} turn=${s.turn !== undefined} bg=${s.background !== undefined}\n`,
    );
  } catch {
    /* tracing is best effort */
  }
}

function usageToTokens(u: LastCallUsage): OCAssistantMessage["tokens"] {
  return { input: u.input, output: u.output, reasoning: 0, cache: { read: u.cacheRead, write: 0 } };
}

/** Registry JSON → pending deliveries (survive an adapter restart). */
function pendingFromStore(list: PersistedPendingDelivery[]): PendingDelivery[] {
  return list.map((p) => ({
    id: p.id,
    text: p.text,
    delivery: p.delivery === "queue" ? "queue" : "steer",
    media: {
      images: (p.images ?? []) as PreparedAttachments["images"],
      files: (p.files ?? []) as PreparedAttachments["files"],
      note: typeof p.note === "string" ? p.note : "",
    },
    ...(p.model !== undefined ? { model: { providerID: p.model.providerID, modelID: p.model.modelID } } : {}),
    ...(p.variant !== undefined ? { variant: p.variant } : {}),
    ...(p.agent !== undefined ? { agent: p.agent } : {}),
  }));
}

function pendingToStore(list: PendingDelivery[]): PersistedPendingDelivery[] {
  return list.map((p) => ({
    id: p.id,
    text: p.text,
    delivery: p.delivery,
    images: p.media.images,
    files: p.media.files,
    ...(p.media.note !== "" ? { note: p.media.note } : {}),
    ...(p.model !== undefined ? { model: { providerID: p.model.providerID, modelID: p.model.modelID } } : {}),
    ...(p.variant !== undefined ? { variant: p.variant } : {}),
    ...(p.agent !== undefined ? { agent: p.agent } : {}),
  }));
}

const DEFAULT_PROMPT_APPEND =
  "Reply in the language the user writes in, and use it for every question and option you pass to AskUser and for any plan you submit with ExitSpecMode. " +
  "When the user writes Chinese, write Chinese.";

/** Extra system prompt for new sessions; `OCDROID_SYSTEM_APPEND` replaces it, an empty value turns it off. */
function promptAppend(): string {
  return (process.env.OCDROID_SYSTEM_APPEND ?? DEFAULT_PROMPT_APPEND).trim();
}

function autonomy(): AutonomyLevel | undefined {
  const raw = process.env.OCDROID_AUTONOMY?.trim().toLowerCase();
  if (!raw) return undefined;
  switch (raw) {
    case "off":
      return AutonomyLevel.Off;
    case "low":
      return AutonomyLevel.Low;
    case "medium":
      return AutonomyLevel.Medium;
    case "high":
      return AutonomyLevel.High;
    default:
      console.error(`[droid] ignoring unknown OCDROID_AUTONOMY="${raw}"; expected off|low|medium|high`);
      return undefined;
  }
}

/** Comma- or whitespace-separated list from an environment variable. */
function envList(name: string): string[] {
  const raw = process.env[name]?.trim();
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

interface TurnState {
  message: OCAssistantMessage;
  record: OCMessageWithParts;
  /** `<kind>:<droid message id>:<block index>` to the part streaming that block. */
  blocks: Map<string, OCTextPart | OCReasoningPart>;
  /** tool_use id to tool part, for results and permission attribution. */
  tools: Map<string, OCToolPart>;
  /** tool_use id to original Droid tool name (for output formatting). */
  rawNames: Map<string, string>;
  /**
   * Droid can run its tools through a `Script` wrapper whose nested calls
   * (Execute, Read, ...) arrive as ordinary tool calls of their own. The
   * wrapper is kept off the UI unless it did something its nested calls
   * did not show, so each action appears once.
   */
  scripts: Map<string, { input: Json; nested: Set<string> }>;
}

interface PendingPermission {
  request: OCPermissionRequest;
  options: Array<{ label: string; value: string }>;
  resolve: (outcome: Outcome) => void;
  managedShellAlways: boolean;
  projectID: string;
  saveAction: string;
  savePatterns: string[];
}

interface PendingQuestion {
  request: OCQuestionRequest;
  /** undefined when the user dismissed the question. */
  resolve: (answers: string[][] | undefined) => void;
}

type AskUserHandler = NonNullable<CreateSessionOptions["askUserHandler"]>;

export interface ManagedSession {
  info: OCSession;
  droidSessionId: string;
  /** undefined while dormant (known from disk, no droid process yet). */
  droid: DroidSession | undefined;
  /** undefined for dormant sessions until history is parsed from the JSONL. */
  messages: OCMessageWithParts[] | undefined;
  status: OCSessionStatus;
  model: OCModelRef | undefined;
  turn: TurnState | undefined;
  /** The user renamed the session; Droid's auto-title must not override it. */
  titleLocked: boolean;
  pending: Map<string, PendingPermission>;
  /** Questions Droid is waiting on (AskUser, plan approval). */
  questions: Map<string, PendingQuestion>;
  dormant: boolean;
  /** Last observed combined mtime of the session's .jsonl/.settings.json on disk. */
  fileMtimeMs?: number;
  /** Settles when the in-flight turn has fully finished (events emitted). */
  turnDone: Promise<void> | undefined;
  /** Agent the UI last used for a prompt; `plan` runs the session in Droid's spec mode. */
  agentMode?: string;
  /** Aborted when the running turn is stopped; plugin tool calls watch it. */
  turnAbort?: AbortController | undefined;
  /** A prompt is being set up (resume, model switch) and its turn has not started yet. */
  preparing?: boolean;
  /** Set while a turn Droid started on its own (a sub-agent finished) is being shown. */
  background?: { done: () => void } | undefined;
  /** A user-requested /compact is in flight; its own flow reports it. */
  manualCompaction?: boolean;
  /** Compaction Droid started on its own (context threshold), awaiting its summary. */
  autoCompaction?: { record: OCAssistantMessage; card: OCToolPart } | undefined;
  /** Droid summary ids already shown, so a late notification does not add a second card. */
  compactedIds?: Set<string>;
  /** Messages sent while a turn ran, queued inside Droid until it picks them up. */
  steered?: Array<{ text: string; id: string; media?: PreparedAttachments }> | undefined;
  /** Messages accepted with `resume:false`, not yet handed to Droid. */
  pendingDeliveries?: PendingDelivery[] | undefined;
  /** Aggregate thinking tokens already attributed from Droid's running totals. */
  reasoningSeen?: number;
  /** Cleans up the session's loopback OpenCode Desktop client-mcp bridge token. */
  cleanupDesktopMcp?: (() => void) | undefined;
}

/** A prompt accepted without starting the agent; delivered on the next run. */
export interface PendingDelivery {
  id: string;
  text: string;
  delivery: "steer" | "queue";
  media: PreparedAttachments;
  model?: OCModelRef;
  variant?: string;
  agent?: string;
}

type EventSink = (directory: string, event: OCEvent) => void;

/** Reasoning efforts a model accepts, as reported by Droid's model list. */
export interface ModelEfforts {
  supported: string[];
  default: string;
}
export type EffortResolver = (modelID: string) => Promise<ModelEfforts | undefined>;
export type ContextLimitRecorder = (modelID: string, limit: number) => void;

export class SessionManager {
  private sessions = new Map<string, ManagedSession>();
  private readonly store: SessionStore;
  private scanCache = new Map<string, { mtimeMs: number; at: number }>();
  private scanAllCache: { mtimeMs: number; at: number } | undefined;
  private resolveEfforts: EffortResolver | undefined;
  private recordContextLimit: ContextLimitRecorder | undefined;
  private permissionStore: PermissionStore | undefined;
  private notifyCapabilities: ((directory: string) => void) | undefined;
  private clientMcpBridge:
    | ((binding: {
        directory: string;
        getPublicSessionId: () => string;
      }) => Promise<{ config: DroidMcpServerConfig; unregister: () => void } | undefined>)
    | undefined;

  constructor(
    private emit: EventSink,
    store?: SessionStore,
    private defaultDirectory?: string,
  ) {
    this.store = store ?? new SessionStore();
  }

  /**
   * Replace the event sink after construction. AdapterServer installs its own
   * SessionManager with `broadcast`; an externally supplied one (tests) points
   * its sink at the server here.
   */
  setSink(sink: EventSink): void {
    this.emit = sink;
  }

  // ------------------------------------------------------------------
  // Phase 2 hooks (agent selection, steer queue)
  // ------------------------------------------------------------------

  /** POST /api/session/{id}/agent: record the UI's agent and mirror spec mode. */
  async setAgent(sessionId: string, agent: string): Promise<void> {
    const s = this.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    s.agentMode = agent;
    if (s.droid !== undefined) {
      // Spec mode only matters on a live session; a prompt applies it for
      // dormant ones (sessions.prompt → applyAgentMode).
      await this.applyAgentMode(s, s.droid, agent).catch(() => undefined);
    }
  }

  /** The agent the UI last selected for the session (undefined = default). */
  getSessionAgent(sessionId: string): string | undefined {
    return this.get(sessionId)?.agentMode;
  }

  /** Messages Droid actually queued for the running turn (`steered` state). */
  steeredItems(sessionId: string): Array<{ id: string; text: string }> {
    const s = this.get(sessionId);
    return s?.steered !== undefined ? [...s.steered] : [];
  }

  /** Remove a queued steer entry before Droid picked it up. */
  cancelSteer(sessionId: string, messageID: string): boolean {
    const s = this.get(sessionId);
    if (s?.steered === undefined) return false;
    const at = s.steered.findIndex((entry) => entry.id === messageID);
    if (at < 0) return false;
    s.steered.splice(at, 1);
    return true;
  }

  /** Prompts accepted with `resume:false`, still waiting to reach Droid. */
  pendingDeliveries(sessionId: string): Array<{ id: string; text: string; delivery: "steer" | "queue" }> {
    const s = this.get(sessionId);
    return (s?.pendingDeliveries ?? []).map((p) => ({ id: p.id, text: p.text, delivery: p.delivery }));
  }

  /** The client cancelled a pending prompt before it reached Droid. */
  cancelPendingDelivery(sessionId: string, messageID: string): boolean {
    const s = this.get(sessionId);
    const at = s?.pendingDeliveries?.findIndex((p) => p.id === messageID) ?? -1;
    if (s === undefined || at < 0) return false;
    s.pendingDeliveries!.splice(at, 1);
    this.persistPending(s);
    return true;
  }

  private persistPending(s: ManagedSession): void {
    this.store.setPending(s.info.id, { droidSessionId: s.droidSessionId, directory: s.info.directory }, pendingToStore(s.pendingDeliveries ?? []));
  }

  /**
   * Hand `resume:false` messages to Droid when the session finally runs. Each
   * goes through queueMessage exactly once; failures stay pending for the next
   * attempt, so a message is never silently dropped.
   */
  private async flushPending(s: ManagedSession, droid: DroidSession): Promise<void> {
    const pending = s.pendingDeliveries ?? [];
    if (pending.length === 0) return;
    s.pendingDeliveries = [];
    for (const entry of pending) {
      try {
        if (entry.model !== undefined) await this.setModel(s.info.id, entry.model, entry.variant).catch(() => undefined);
        if (entry.agent !== undefined && entry.agent !== "") await this.applyAgentMode(s, droid, entry.agent).catch(() => undefined);
        const hasMedia = entry.media.images.length > 0 || entry.media.files.length > 0;
        const body = entry.text.trim() === "" && hasMedia ? "See the attached file." : entry.text;
        await droid.queueMessage(body, {
          ...(entry.media.images.length > 0 ? { images: entry.media.images } : {}),
          ...(entry.media.files.length > 0 ? { files: entry.media.files } : {}),
          queuePlacement: QueuePlacement.EndOfTurn,
        });
        (s.steered ??= []).push({ text: body, id: entry.id, media: entry.media });
      } catch {
        (s.pendingDeliveries ??= []).unshift(entry);
      }
    }
    this.persistPending(s);
  }

  // ------------------------------------------------------------------
  // lifecycle
  // ------------------------------------------------------------------

  async create(directory: string, title?: string, parentID?: string): Promise<OCSession> {
    const holder: { s?: ManagedSession } = {};
    const modelId = process.env.OCDROID_MODEL?.trim();
    const append = promptAppend();
    const preloadToolIds = envList("OCDROID_PRELOAD_TOOLS");
    // Windows-only: Droid keeps just a fixed handful of tools in context, so
    // every other tool needs ToolSearch first. Preloading the Niubash shell MCP
    // lets the first turn call it directly. An explicit OCDROID_PRELOAD_TOOLS
    // (even empty) wins over this default.
    if (process.env.OCDROID_PRELOAD_TOOLS === undefined && process.platform === "win32") {
      preloadToolIds.push("mcp:niubash");
    }
    const disabledToolIds = envList("OCDROID_DISABLED_TOOLS");
    const { servers: mcpServers, cleanup: cleanupDesktopMcp } = await this.sessionMcpServers(holder, directory);
    const level = autonomy();
    const baseOptions = {
      cwd: directory,
      ...(level !== undefined ? { autonomyLevel: level } : {}),
      ...(modelId ? { modelId } : {}),
      ...(disabledToolIds.length > 0 ? { disabledToolIds } : {}),
      // Only new sessions: the SDK cannot set a system prompt when resuming one.
      ...(append !== "" ? { systemPrompt: { type: "preset" as const, preset: "droid" as const, append } } : {}),
      permissionHandler: (p: unknown) => this.onPermission(holder.s, p),
      askUserHandler: (p: Parameters<AskUserHandler>[0]) => this.onAskUser(holder.s, p),
      mcpServers,
    };
    const daemon = await getDaemon();
    let droid: DroidSession;
    try {
      if (preloadToolIds.length > 0) {
        try {
          droid = await daemon.sessions.create({ ...baseOptions, preloadToolIds });
        } catch (err) {
          if (process.env.OCDROID_PRELOAD_STRICT === "1") throw err;
          console.error(
            `[droid] preloadToolIds (${preloadToolIds.join(", ")}) failed, retrying without preload:`,
            err instanceof Error ? err.message : err,
          );
          droid = await daemon.sessions.create(baseOptions);
        }
      } else {
        droid = await daemon.sessions.create(baseOptions);
      }
    } catch (err) {
      cleanupDesktopMcp?.();
      throw err;
    }
    if (typeof title === "string" && title.trim() !== "" && title !== "New session") {
      await daemon.sessions.rename(droid.id, title).catch(() => undefined);
    }

    const now = Date.now();
    const info: OCSession = {
      id: ocIdFor(droid.id),
      projectID: directory,
      directory,
      title: title ?? "New session",
      version: ADAPTER_VERSION,
      time: { created: now, updated: now },
      ...(parentID !== undefined ? { parentID } : {}),
    };
    const managed: ManagedSession = {
      info,
      droidSessionId: droid.id,
      droid,
      messages: [],
      status: { type: "idle" },
      model: undefined,
      turn: undefined,
      titleLocked: title !== undefined && title !== "",
      pending: new Map(),
      questions: new Map(),
      dormant: false,
      turnDone: undefined,
      reasoningSeen: 0,
      cleanupDesktopMcp,
    };
    holder.s = managed;
    await this.configure(droid);
    this.watchUsage(managed, droid);
    this.sessions.set(info.id, managed);

    this.emit(directory, { type: "session.created", properties: { info } });
    // Announce the real model after session.created so the client already knows
    // the session when the switch marker lands in its transcript.
    this.applyModel(managed, droid.settings.modelId);
    this.backfillContextLimit(droid, droid.settings.modelId);
    this.persistMeta(managed);
    this.notifyCapabilitiesReady(directory);
    return info;
  }

  /**
   * Session-scoped MCP servers handed to Droid at create/resume: OpenChamber's
   * plugin tools plus the loopback bridge for OpenCode Desktop (Rune) client tools.
   */
  private async sessionMcpServers(
    holder: { s?: ManagedSession | undefined },
    directory: string,
  ): Promise<{ servers: DroidMcpServerConfig[]; cleanup?: (() => void) | undefined }> {
    const servers: DroidMcpServerConfig[] = [];
    const plugins = await loadPluginTools(this.defaultDirectory ?? directory);
    const pluginServer = buildPluginServer(plugins, {
      sessionID: () => holder.s?.info.id ?? "",
      directory,
      messageID: () => holder.s?.turn?.message.id ?? "",
      agent: () => holder.s?.agentMode ?? getAgentName(),
      signal: () => holder.s?.turnAbort?.signal ?? new AbortController().signal,
    });
    if (pluginServer !== undefined) servers.push(pluginServer);

    let cleanup: (() => void) | undefined;
    if (this.clientMcpBridge !== undefined) {
      const bridge = await this.clientMcpBridge({
        directory,
        getPublicSessionId: () => {
          const id = holder.s?.info.id;
          if (id === undefined || id === "") return "";
          return this.getPublicId(id) ?? id;
        },
      });
      if (bridge !== undefined) {
        servers.push(bridge.config);
        cleanup = bridge.unregister;
      }
    }
    return { servers, cleanup };
  }

  /** Autonomy is re-applied on resume, where the SDK does not accept it as an option. */
  private async configure(droid: DroidSession): Promise<void> {
    const level = autonomy();
    await droid
      .updateSettings((level !== undefined ? { autonomyLevel: level } : {}) as Parameters<DroidSession["updateSettings"]>[0])
      .catch((err: unknown) => console.error("[droid] could not apply session settings:", err instanceof Error ? err.message : err));
  }

  /**
   * Droid's stream only carries session-wide running totals, which grow past the
   * model's window and say nothing about context size. The raw notification also
   * has `lastCallTokenUsage`, the size of the latest model call, which is what
   * OpenCode records per message and what OpenChamber divides by the context limit.
   */
  private watchUsage(s: ManagedSession, droid: DroidSession): void {
    droid.onNotification((n) => {
      const raw = n as unknown as Json;
      const inner = ((raw.params as { notification?: Json } | undefined)?.notification ?? raw) as Json;
      this.onBackgroundNotification(s, inner);
      if (inner?.type === "droid_working_state_changed" || inner?.type === "session_compacted") {
        this.onCompactionNotification(s, inner);
        return;
      }
      if (inner?.type !== "session_token_usage_changed") return;
      // The stream's aggregate `tokenUsage` carries thinking tokens, while
      // `lastCallTokenUsage` does not (droid-sdk 0.12 strips every field except
      // input/cacheRead/output). Attribute the aggregate delta to the running
      // turn so tokens.reasoning is real upstream data, never a character count.
      const aggregateRaw = inner.tokenUsage;
      const aggregate =
        aggregateRaw !== null && typeof aggregateRaw === "object"
          ? (aggregateRaw as Record<string, unknown>).thinkingTokens
          : undefined;
      if (typeof aggregate === "number" && Number.isFinite(aggregate)) {
        const seen = s.reasoningSeen ?? 0;
        if (aggregate > seen && s.turn !== undefined) {
          s.turn.message.tokens.reasoning += aggregate - seen;
          this.emit(s.info.directory, { type: "message.updated", properties: { info: s.turn.message } });
        }
        s.reasoningSeen = Math.max(seen, aggregate);
      }
      const turn = s.turn;
      const usage = lastCallUsage(inner.lastCallTokenUsage);
      if (turn === undefined || usage === undefined) return;
      const before = turn.message.tokens;
      if (before.input === usage.input && before.output === usage.output && before.cache.read === usage.cacheRead) return;
      // Keep the reasoning just attributed: this object only knows the last call.
      turn.message.tokens = { ...usageToTokens(usage), reasoning: before.reasoning };
      this.emit(s.info.directory, { type: "message.updated", properties: { info: turn.message } });
    });
  }

  /**
   * Sub-agents, background commands and background scripts run on after the turn
   * that started them. When one finishes, Droid starts a turn of its own, opened
   * by a `*-completion:` message, to report on it. That turn never shows up in
   * `stream()`, so it is followed through the notifications.
   */
  private onBackgroundNotification(s: ManagedSession, inner: Json): void {
    traceNotification(s, inner);
    if (inner.type === "create_message") this.onSteerPickedUp(s, inner.message as Json | undefined);
    if (s.background === undefined) {
      if (!this.startsBackgroundTurn(s, inner)) return;
      this.beginBackgroundTurn(s);
    } else if (inner.type === "agent_turn_completed") {
      this.endBackgroundTurn(s, inner.reason === "error" ? "error" : "stop");
      return;
    } else if (inner.type === "droid_working_state_changed" && inner.newState === "idle") {
      this.endBackgroundTurn(s, "stop");
      return;
    }
    const ev = notificationToEvent(inner);
    if (ev !== undefined) this.onDroidEvent(s, ev);
  }

  /**
   * A message sent while Droid works is queued and picked up before its next
   * model call, so what follows answers it. Close the assistant message that was
   * running and open a new one under the user's message, as OpenCode does.
   */
  private onSteerPickedUp(s: ManagedSession, message: Json | undefined): void {
    if (message?.role !== "user" || s.steered === undefined || !Array.isArray(message.content)) return;
    const text = (message.content as Json[])
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("");
    const at = s.steered.findIndex((entry) => entry.text.trim() === text.trim());
    if (at < 0) return;
    const [entry] = s.steered.splice(at, 1);
    const turn = s.turn;
    if (turn === undefined || entry === undefined) return;
    this.finalizeDanglingTools(s, turn);
    turn.message.time.completed = Date.now();
    turn.message.finish = "stop";
    this.emit(s.info.directory, { type: "message.updated", properties: { info: turn.message } });
    const assistant = this.newAssistantMessage(s, entry.id);
    const record: OCMessageWithParts = { info: assistant, parts: [] };
    s.messages?.push(record);
    s.turn = { message: assistant, record, blocks: new Map(), tools: new Map(), rawNames: new Map(), scripts: new Map() };
    this.emit(s.info.directory, { type: "message.updated", properties: { info: assistant } });
  }

  /**
   * Hand a message to a running turn via SDK 0.12's `queueMessage()` API; any
   * failure falls back to waiting for the turn to end.
   */
  private async steer(s: ManagedSession, droid: DroidSession, text: string, userID: string, media: PreparedAttachments): Promise<boolean> {
    if (s.turn === undefined || s.preparing === true || s.manualCompaction === true || s.autoCompaction !== undefined) return false;
    if (s.turnAbort?.signal.aborted === true) return false;
    const hasMedia = media.images.length > 0 || media.files.length > 0;
    const body = text.trim() === "" && hasMedia ? "See the attached file." : text;
    try {
      await droid.queueMessage(body, {
        ...(media.images.length > 0 ? { images: media.images } : {}),
        ...(media.files.length > 0 ? { files: media.files } : {}),
        queuePlacement: QueuePlacement.EndOfTurn,
      });
    } catch {
      return false;
    }
    (s.steered ??= []).push({ text: body, id: userID });
    return true;
  }

  /**
   * A turn nobody asked for starts with the completion message, or, when that was
   * swallowed because a turn was still being closed, with the first thing Droid
   * says or runs in it. Calls nested in a background script also arrive while
   * the session is idle; they are not a turn and must not make it busy.
   */
  private startsBackgroundTurn(s: ManagedSession, inner: Json): boolean {
    if (s.turn !== undefined || s.preparing === true || s.manualCompaction === true || s.autoCompaction !== undefined) return false;
    const message = inner.message as Json | undefined;
    switch (inner.type) {
      case "create_message":
        if (typeof message?.id !== "string") return false;
        return BACKGROUND_COMPLETION.test(message.id) || (message.role === "assistant" && !message.id.startsWith("repl-"));
      case "assistant_text_delta":
      case "thinking_text_delta":
        return true;
      case "tool_call": {
        const id = (inner.toolUse as Json | undefined)?.id;
        return typeof id === "string" && id.startsWith("call_");
      }
      default:
        return false;
    }
  }

  private beginBackgroundTurn(s: ManagedSession): void {
    let parentID = "";
    for (let i = (s.messages?.length ?? 0) - 1; i >= 0; i -= 1) {
      if (s.messages![i]!.info.role === "user") {
        parentID = s.messages![i]!.info.id;
        break;
      }
    }
    let done: () => void = () => undefined;
    s.turnDone = new Promise<void>((resolve) => (done = resolve));
    s.background = { done };
    this.openTurn(s, parentID);
  }

  private endBackgroundTurn(s: ManagedSession, finish: string): void {
    const background = s.background;
    if (background === undefined) return;
    s.background = undefined;
    this.finishTurn(s, finish);
    background.done();
  }

  /** Attach to a dormant session via the shared daemon without clobbering its saved settings. */
  private async revive(s: ManagedSession): Promise<DroidSession> {
    if (s.droid !== undefined) return s.droid;
    const holder = { s };
    const daemon = await getDaemon();
    s.cleanupDesktopMcp?.();
    const { servers: mcpServers, cleanup } = await this.sessionMcpServers(holder, s.info.directory);
    let droid: DroidSession;
    try {
      droid = await daemon.sessions.resume(s.droidSessionId, {
        permissionHandler: (p) => this.onPermission(holder.s, p),
        askUserHandler: (p) => this.onAskUser(holder.s, p),
        mcpServers,
      });
    } catch (err) {
      cleanup?.();
      throw err;
    }
    s.cleanupDesktopMcp = cleanup;
    this.watchUsage(s, droid);
    s.droid = droid;
    s.dormant = false;
    this.ensureMessages(s);
    // A resumed session already has thinking tokens in its running totals; seed
    // the baseline so the next turn is not credited with all of history.
    const sessionFile = findSessionFile(s.droidSessionId, s.info.directory);
    s.reasoningSeen = sessionFile === undefined ? 0 : (readThinkingUsage(sessionFile) ?? 0);
    this.applyModel(s, droid.settings.modelId);
    this.backfillContextLimit(droid, droid.settings.modelId);
    this.notifyCapabilitiesReady(s.info.directory);
    return droid;
  }

  list(directory?: string): OCSession[] {
    if (directory !== undefined) {
      this.ensureScanned(directory);
      return [...this.sessions.values()].map((s) => s.info).filter((s) => samePath(s.directory, directory));
    }
    return [...this.sessions.values()].filter((s) => !s.dormant).map((s) => s.info);
  }

  /** Every session on disk plus live ones; backs the directory-less global list. */
  listAll(): OCSession[] {
    this.ensureAllScanned();
    return [...this.sessions.values()].map((s) => s.info);
  }

  get(sessionId: string): ManagedSession | undefined {
    return this.sessions.get(sessionId) ?? this.resolveRestored(sessionId);
  }

  async remove(sessionId: string): Promise<boolean> {
    const s = this.get(sessionId);
    if (!s) return false;
    this.sessions.delete(sessionId);
    this.emit(s.info.directory, { type: "session.deleted", properties: { info: s.info } });
    this.cancelPending(s);
    s.cleanupDesktopMcp?.();
    s.cleanupDesktopMcp = undefined;
    if (s.droid !== undefined) await s.droid.close().catch(() => undefined);
    removeDroidSessionFiles(s.droidSessionId, s.info.directory);
    this.store.remove(sessionId);
    return true;
  }

  /**
   * PATCH /session/{id}: rename and/or archive/unarchive. Writes directly to
   * Droid through the shared daemon for both dormant and live sessions so
   * Factory App and OpenChamber stay in sync.
   */
  async update(
    sessionId: string,
    patch: { title?: string | undefined; archived?: number | undefined; metadata?: Record<string, unknown> | undefined },
  ): Promise<OCSession | undefined> {
    const s = this.get(sessionId);
    if (!s) return undefined;
    const needsDaemon = (typeof patch.title === "string" && patch.title.trim() !== "") || patch.archived !== undefined;
    const daemon = needsDaemon ? await getDaemon() : undefined;

    if (typeof patch.title === "string" && patch.title.trim() !== "") {
      await daemon!.sessions.rename(s.droidSessionId, patch.title);
      s.info.title = patch.title;
      s.titleLocked = true;
    }
    if (patch.archived !== undefined) {
      if (patch.archived > 0) {
        await daemon!.sessions.archive(s.droidSessionId);
        s.info.time.archived = patch.archived;
      } else {
        await daemon!.sessions.unarchive(s.droidSessionId);
        delete s.info.time.archived;
      }
    }
    if (patch.metadata !== undefined) {
      if (Object.keys(patch.metadata).length > 0) s.info.metadata = patch.metadata;
      else delete s.info.metadata;
      this.persistMeta(s);
    }
    if (needsDaemon) {
      const file = findSessionFile(s.droidSessionId, s.info.directory);
      const scanned = file === undefined ? undefined : scanSessionFile(file, { includeEmpty: true });
      if (scanned !== undefined) {
        s.fileMtimeMs = scanned.mtimeMs;
        if (patch.archived !== undefined && patch.archived > 0 && scanned.archivedAt !== undefined) {
          s.info.time.archived = scanned.archivedAt;
        }
      }
    }
    s.info.time.updated = Date.now();
    this.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
    return s.info;
  }

  messages(sessionId: string): OCMessageWithParts[] | undefined {
    const s = this.get(sessionId);
    return s ? this.ensureMessages(s) : undefined;
  }

  /** The list from the newest TodoWrite call, which is how Droid's own todo panel works. */
  todos(sessionId: string): OCTodo[] | undefined {
    const s = this.get(sessionId);
    if (s === undefined) return undefined;
    const messages = this.ensureMessages(s);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const parts = messages[i]!.parts;
      for (let j = parts.length - 1; j >= 0; j -= 1) {
        const part = parts[j]!;
        const todos = part.type === "tool" ? todosOfPart(part) : undefined;
        if (todos !== undefined) return todos;
      }
    }
    return [];
  }

  statuses(): Record<string, OCSessionStatus> {
    const out: Record<string, OCSessionStatus> = {};
    for (const s of this.sessions.values()) out[s.info.id] = s.status;
    return out;
  }

  async abort(sessionId: string, options?: { resume?: boolean }): Promise<boolean> {
    const s = this.get(sessionId);
    if (!s) return false;
    if (s.droid === undefined) return false; // dormant sessions are idle: nothing to interrupt
    // SessionInterruptResponse.interrupted: "whether an active execution owned
    // by this OpenCode process was interrupted" - not just whether a session exists.
    const active = s.turn !== undefined || s.status.type !== "idle" || s.preparing === true || s.steered !== undefined;
    // resume=true keeps the pending steer input (and queued messages) for the
    // run that follows the interrupt; the default drops it.
    const resume = options?.resume === true;
    const droid = s.droid;
    const toResume = resume ? [...(s.steered ?? [])] : [];
    this.cancelPending(s);
    if (!resume) {
      s.steered = undefined;
      s.pendingDeliveries = undefined;
      this.persistPending(s);
    }
    // Tell the SSE translator the execution was interrupted before the idle
    // that follows, so it finalises as interrupted rather than succeeded.
    if (s.turn !== undefined || s.status.type !== "idle") {
      this.emit(s.info.directory, { type: "session.aborted", properties: { sessionID: s.info.id, reason: "user" } });
    }
    s.turnAbort?.abort();
    await droid.interrupt().catch(() => undefined);
    if (resume && toResume.length > 0) {
      // Droid drops its queue when the run is aborted, so the adapter keeps the
      // replayable copy and hands it back: the steer input continues after the
      // interrupt instead of silently disappearing.
      s.steered = undefined;
      for (const entry of toResume) {
        try {
          await droid.queueMessage(entry.text, {
            ...(entry.media !== undefined && entry.media.images.length > 0 ? { images: entry.media.images } : {}),
            ...(entry.media !== undefined && entry.media.files.length > 0 ? { files: entry.media.files } : {}),
            queuePlacement: QueuePlacement.EndOfTurn,
          });
          (s.steered ??= []).push(entry);
        } catch {
          // Droid refused the replay: keep it parked so the next run delivers it.
          (s.pendingDeliveries ??= []).unshift({
            id: entry.id,
            text: entry.text,
            delivery: "steer",
            media: entry.media ?? { images: [], files: [], note: "" },
          });
        }
      }
      this.persistPending(s);
    }
    return active;
  }

  async disposeAll(): Promise<void> {
    for (const s of this.sessions.values()) {
      s.cleanupDesktopMcp?.();
      s.cleanupDesktopMcp = undefined;
    }
    await Promise.all([...this.sessions.values()].map((s) => (s.droid !== undefined ? s.droid.close().catch(() => undefined) : undefined)));
    this.sessions.clear();
  }

  // ------------------------------------------------------------------
  // models
  // ------------------------------------------------------------------

  /**
   * POST /api/session/{id}/model. OpenChamber awaits this before every prompt,
   * so it is the path from the model picker to Droid. Errors are not swallowed:
   * a silent no-op lets the UI and Droid disagree about the model.
   */
  async setModel(sessionId: string, ref: OCModelRef, variant?: string): Promise<OCModelRef> {
    const s = this.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    const droid = await this.revive(s);
    let changed = false;
    if (s.model === undefined || s.model.modelID !== ref.modelID) {
      await droid.updateSettings({ modelId: ref.modelID });
      this.applyModel(s, droid.settings.modelId || ref.modelID);
      changed = true;
    }
    await this.applyReasoningEffort(droid, s.model?.modelID ?? ref.modelID, variant);
    if (changed) this.backfillContextLimit(droid, s.model?.modelID ?? ref.modelID);
    return s.model ?? { providerID: PROVIDER_ID, modelID: ref.modelID };
  }

  /**
   * The UI's "variant" is a Droid reasoning effort. No variant means the picker
   * is on the model's default, so the effort is reset to it; otherwise a level
   * chosen for the previous model would silently carry over.
   */
  private async applyReasoningEffort(droid: DroidSession, modelID: string, variant: string | undefined): Promise<void> {
    const efforts = await this.resolveEfforts?.(modelID);
    if (efforts === undefined) return;
    const wanted = variant !== undefined && efforts.supported.includes(variant) ? variant : efforts.default;
    if (droid.settings.reasoningEffort === wanted) return;
    try {
      await droid.updateSettings({ reasoningEffort: wanted } as Parameters<DroidSession["updateSettings"]>[0]);
    } catch (err) {
      console.error(`[model] could not set reasoning effort "${wanted}" for ${modelID}:`, err instanceof Error ? err.message : err);
    }
  }

  setEffortResolver(resolver: EffortResolver): void {
    this.resolveEfforts = resolver;
  }

  setContextLimitRecorder(recorder: ContextLimitRecorder): void {
    this.recordContextLimit = recorder;
  }

  setPermissionStore(store: PermissionStore): void {
    this.permissionStore = store;
  }

  setCapabilitiesNotifier(fn: (directory: string) => void): void {
    this.notifyCapabilities = fn;
  }

  setClientMcpBridge(
    fn: (binding: {
      directory: string;
      getPublicSessionId: () => string;
    }) => Promise<{ config: DroidMcpServerConfig; unregister: () => void } | undefined>,
  ): void {
    this.clientMcpBridge = fn;
  }

  private notifyCapabilitiesReady(directory: string): void {
    if (this.notifyCapabilities === undefined) return;
    try {
      this.notifyCapabilities(directory);
    } catch {
      /* best effort */
    }
  }

  /** opportunistically backfill a model's context window from a live session. */
  private backfillContextLimit(droid: DroidSession, modelId: unknown): void {
    if (this.recordContextLimit === undefined || typeof modelId !== "string" || modelId === "") return;
    const record = this.recordContextLimit;
    void droid
      .getContextStats()
      .then((stats) => {
        if (Number.isFinite(stats.limit) && stats.limit > 0) record(modelId, stats.limit);
      })
      .catch(() => undefined);
  }

  /** Single funnel for "Droid is now running this model": adopt, persist, tell the UI. */
  private applyModel(s: ManagedSession, modelId: unknown): boolean {
    if (typeof modelId !== "string" || modelId === "") return false;
    const previous = s.model;
    if (previous !== undefined && previous.modelID === modelId) return false;
    const model: OCModelRef = { providerID: PROVIDER_ID, modelID: modelId };
    s.model = model;
    this.persistMeta(s);
    this.emit(s.info.directory, {
      type: "model.changed",
      properties: { sessionID: s.info.id, model, ...(previous !== undefined ? { previous } : {}) },
    });
    return true;
  }

  // ------------------------------------------------------------------
  // prompt / turn
  // ------------------------------------------------------------------

  async prompt(
    sessionId: string,
    text: string,
    model?: OCModelRef,
    noReply = false,
    messageID?: string,
    variant?: string,
    attachments: Attachment[] = [],
    agent?: string,
  ): Promise<void> {
    const s = this.get(sessionId);
    if (!s) throw new Error(`unknown session: ${sessionId}`);
    const media = prepareAttachments(attachments);

    // Resuming a dormant session and switching model can take several seconds.
    // The UI treats "idle with an unanswered user message" as a lost prompt after
    // a few seconds, so the session goes busy before any of that work starts.
    const wasBusy = s.turn !== undefined || s.status.type !== "idle" || s.preparing === true;
    const owner = !noReply && !wasBusy;
    if (owner) {
      s.preparing = true;
      this.setStatus(s, { type: "busy" });
    }
    let reported = false;
    try {
      const droid = await this.revive(s);
      this.ensureMessages(s);

      if (model !== undefined) {
        try {
          await this.setModel(sessionId, model, variant);
        } catch (err) {
          reported = true;
          this.emitError(s, err instanceof Error ? err.message : String(err));
          throw err;
        }
      }

      if (agent !== undefined && agent !== "" && !wasBusy && !noReply) {
        try {
          await this.applyAgentMode(s, droid, agent);
        } catch (err) {
          reported = true;
          this.emitError(s, err instanceof Error ? err.message : String(err));
          throw err;
        }
      }

      // OpenChamber sends a client-generated messageID with its optimistic insert;
      // the server must reuse it so the echoed events reconcile the optimistic
      // entry in place instead of rendering the user's message twice.
      const userMsg: OCUserMessage = {
        id: typeof messageID === "string" && messageID !== "" ? messageID : id("msg"),
        sessionID: s.info.id,
        role: "user",
        time: { created: Date.now() },
        agent: s.agentMode ?? getAgentName(),
        model: s.model ?? model ?? { providerID: PROVIDER_ID, modelID: "unknown" },
      };
      const parts: OCPart[] = text !== "" ? [{ id: id("prt"), sessionID: s.info.id, messageID: userMsg.id, type: "text", text }] : [];
      for (const att of attachments) {
        parts.push({ id: id("prt"), sessionID: s.info.id, messageID: userMsg.id, type: "file", mime: att.mime, ...(att.filename !== undefined ? { filename: att.filename } : {}), url: att.url });
      }
      s.messages?.push({ info: userMsg, parts });
      s.info.time.updated = Date.now();
      const titleText = text.trim() !== "" ? text : (attachments[0]?.filename ?? "");
      if (s.info.title === "New session" && titleText !== "") {
        s.info.title = titleText.slice(0, 60);
        this.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
      }
      this.emit(s.info.directory, { type: "message.updated", properties: { info: userMsg } });
      for (const p of parts) this.emitPart(s, p);

      if (noReply) {
        // resume:false: keep the message in the inbox without starting the
        // agent. It is delivered (once) when the session next runs, and
        // survives an adapter restart through the registry.
        (s.pendingDeliveries ??= []).push({
          id: userMsg.id,
          text: text + media.note,
          delivery: "steer",
          media,
          ...(model !== undefined ? { model } : {}),
          ...(variant !== undefined ? { variant } : {}),
          ...(agent !== undefined && agent !== "" ? { agent } : {}),
        });
        this.persistPending(s);
        return;
      }
      // An interrupted turn needs a moment to wind down; wait for it rather than
      // failing a prompt the user sent right after pressing stop.
      // A compaction in flight also leaves the session busy without a turn.
      if (wasBusy) {
        if (await this.steer(s, droid, text + media.note, userMsg.id, media)) return;
        await Promise.race([s.turnDone, new Promise<void>((resolve) => setTimeout(resolve, 15_000))]);
        if (s.turn !== undefined || s.status.type !== "idle" || s.preparing === true) throw new Error("session is busy");
      }
      s.preparing = false;
      s.steered = undefined;
      s.turnDone = this.runTurn(s, droid, text + media.note, userMsg.id, media);
      // Hand parked `resume:false` messages to the running turn so Droid takes
      // them in before its next model call (queueing before the turn starts
      // would make it consume them as the active prompt and error the turn).
      await this.flushPending(s, droid);
    } catch (err) {
      if (owner) {
        s.preparing = false;
        if (!reported) this.emitError(s, err instanceof Error ? err.message : String(err));
        this.setStatus(s, { type: "idle" });
        this.emit(s.info.directory, { type: "session.idle", properties: { sessionID: s.info.id } });
      }
      throw err;
    }
  }

  /**
   * The UI's `plan` agent is Droid's spec mode: the model researches and
   * proposes a plan, which the user approves before anything is changed. Every
   * other agent runs in the normal mode, so the mode follows the agent picker.
   */
  private async applyAgentMode(s: ManagedSession, droid: DroidSession, agent: string): Promise<void> {
    s.agentMode = agent;
    const inSpec = droid.settings.interactionMode === "spec";
    if (agent === PLAN_AGENT && !inSpec) await droid.enterSpecMode();
    else if (agent !== PLAN_AGENT && inSpec) await droid.exitSpecMode();
  }

  /**
   * POST /session/{id}/summarize and /api/session/{id}/compact. Droid compacts in
   * place (same session id, a `compaction_state` record is appended), so the
   * transcript shown in the UI is kept, as in OpenCode, while Droid's own context
   * shrinks. `model` only switches the session when it differs from the current
   * one: re-sending the current model would reset the chosen reasoning effort.
   */
  async compact(sessionId: string, model?: OCModelRef): Promise<void> {
    const s = this.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    if (s.turn !== undefined || s.status.type !== "idle") throw new Error("session is busy");
    const droid = await this.revive(s);
    if (model !== undefined && s.model?.modelID !== model.modelID) await this.setModel(sessionId, model);
    const done = this.runCompaction(s, droid);
    s.turnDone = done.catch(() => undefined);
    await done;
  }

  /**
   * POST /session/{id}/fork, used by OpenChamber's /btw side conversations and
   * "fork from here". As in OpenCode, the new session holds the messages before
   * `messageID`. Droid cuts there with a rewind that restores no files, so the
   * working tree is untouched. An assistant message keeps its whole turn: the cut
   * is at the next user message. Without a cut point the whole transcript is copied.
   * The new session is registered dormant, like one restored from disk, so
   * its first prompt starts a droid process bound to the new session.
   */
  async fork(sessionId: string, messageID?: string): Promise<OCSession> {
    const s = this.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    const cutAt = messageID === undefined ? undefined : this.droidCutPoint(s, messageID);
    const daemon = await getDaemon();
    const title = this.forkTitle(s);
    const runFork = async (): Promise<string> =>
      cutAt === undefined
        ? (await daemon.sessions.fork(s.droidSessionId, { title })).newSessionId
        : (
            await daemon.sessions.rewind(s.droidSessionId, {
              messageId: cutAt,
              filesToRestore: [],
              filesToDelete: [],
              forkTitle: title,
            })
          ).newSessionId;
    const forkViaResume = async (): Promise<string> => {
      const reader = await daemon.sessions.resume(s.droidSessionId, {});
      try {
        return await runFork();
      } finally {
        await reader.close().catch(() => undefined);
      }
    };
    let droidId: string;
    if (s.droid === undefined) {
      droidId = await forkViaResume();
    } else {
      try {
        droidId = await runFork();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("No active session found")) throw err;
        droidId = await forkViaResume();
      }
    }

    let file = findSessionFile(droidId, s.info.directory);
    for (let i = 0; file === undefined && i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      file = findSessionFile(droidId, s.info.directory);
    }
    const scanned = file === undefined ? undefined : scanSessionFile(file, { includeEmpty: true });
    if (scanned === undefined) throw new Error("forked session was not written to disk");

    // Do NOT set OpenCode parentID on forked sessions: OpenChamber treats any
    // session with parentID as a read-only subagent session and disables input.
    const child = this.adopt(scanned);
    child.titleLocked = true;
    this.emit(child.info.directory, { type: "session.created", properties: { info: child.info } });
    return child.info;
  }

  /**
   * Droid's id of the user message a fork at `messageID` has to stop before, or
   * undefined when nothing follows the cut (the whole transcript is kept).
   */
  private droidCutPoint(s: ManagedSession, messageID: string): string | undefined {
    const messages = this.ensureMessages(s);
    const at = messages.findIndex((m) => m.info.id === messageID);
    if (at < 0) throw new Error(`unknown message: ${messageID}`);
    const isTyped = (m: OCMessageWithParts): boolean => m.info.role === "user" && !m.parts.some((p) => p.type === "compaction");
    let cut = at;
    while (cut < messages.length && !isTyped(messages[cut]!)) cut += 1;
    if (cut >= messages.length) return undefined;

    const file = findSessionFile(s.droidSessionId, s.info.directory);
    const droidIds = file === undefined ? [] : userMessageDroidIds(file);
    if (droidIds.includes(messageID)) return messageID;
    const typed = messages.filter(isTyped);
    const target = messages[cut]!;
    const direct = droidIds.find((raw) => target.info.id === `msg_${raw.replace(/[^A-Za-z0-9_]/g, "_")}` || target.info.id === raw);
    if (direct !== undefined) return direct;
    const idx = typed.indexOf(target);
    const found = droidIds[idx];
    if (found !== undefined && droidIds.length === typed.length) return found;
    // Fallback when counts differ (e.g. optimistic message or context-injected record):
    // align from the end of the transcript if indices still land inside droidIds.
    const fromEnd = droidIds.length - (typed.length - idx);
    if (fromEnd >= 0 && fromEnd < droidIds.length) return droidIds[fromEnd];
    throw new Error(`cannot map message ${messageID} to the Droid transcript`);
  }

  /** "<title> (fork #n)", numbered after the highest fork of the same title in the directory. */
  private forkTitle(s: ManagedSession): string {
    const base = s.info.title.replace(/ \(fork #\d+\)$/, "");
    let highest = 0;
    for (const other of this.sessions.values()) {
      if (!samePath(other.info.directory, s.info.directory)) continue;
      const m = /^(.*) \(fork #(\d+)\)$/.exec(other.info.title);
      if (m !== null && m[1] === base) highest = Math.max(highest, Number(m[2]));
    }
    return `${base} (fork #${highest + 1})`;
  }

  /**
   * Adds the transcript OpenCode produces for a compaction: a user message with a
   * `compaction` part (shown as /compact) answered by a flagged summary message
   * whose card is filled in once Droid has written the summary.
   */
  private openCompaction(s: ManagedSession, auto: boolean): { user: OCMessageWithParts; record: OCAssistantMessage; card: OCToolPart } {
    const { user, summary } = compactionMessages({
      sessionID: s.info.id,
      directory: s.info.directory,
      agentName: getAgentName(),
      model: s.model ?? { providerID: PROVIDER_ID, modelID: "unknown" },
      userId: id("msg"),
      summaryId: id("msg"),
      userPartId: id("prt"),
      created: Date.now(),
      auto,
    });
    const record = summary.info as OCAssistantMessage;
    this.ensureMessages(s).push(user, summary);
    this.emit(s.info.directory, { type: "message.updated", properties: { info: user.info } });
    for (const p of user.parts) this.emitPart(s, p);
    this.emit(s.info.directory, { type: "message.updated", properties: { info: record } });
    const card = compactionToolPart({ id: id("prt"), sessionID: s.info.id, messageID: record.id, start: Date.now() });
    summary.parts.push(card);
    this.emitPart(s, card);
    return { user, record, card };
  }

  private closeCompaction(s: ManagedSession, record: OCAssistantMessage, card: OCToolPart, text: string): void {
    const now = Date.now();
    completeCompactionPart(card, text.trim() !== "" ? text : COMPACTED_FALLBACK_TEXT, now);
    this.emitPart(s, card);
    record.time.completed = now;
    record.finish = "stop";
    this.emit(s.info.directory, { type: "message.updated", properties: { info: record } });
    s.info.time.updated = now;
    this.persistMeta(s);
    this.emit(s.info.directory, { type: "session.compacted", properties: { sessionID: s.info.id } });
  }

  private failCompaction(s: ManagedSession, record: OCAssistantMessage, card: OCToolPart, err: unknown): void {
    const failedAt = Date.now();
    const message = err instanceof Error ? err.message : String(err);
    card.state = { status: "error", input: {}, error: message, time: { start: card.state.status === "pending" ? failedAt : card.state.time.start, end: failedAt } };
    this.emitPart(s, card);
    record.time.completed = failedAt;
    record.finish = "error";
    record.error = { name: "UnknownError", data: { message } };
    this.emit(s.info.directory, { type: "message.updated", properties: { info: record } });
    this.emit(s.info.directory, {
      type: "session.compaction.failed",
      properties: { sessionID: s.info.id, reason: "manual", error: { message } },
    });
  }

  private async runCompaction(s: ManagedSession, droid: DroidSession): Promise<void> {
    this.setStatus(s, { type: "busy" });
    s.manualCompaction = true;
    const { record, card } = this.openCompaction(s, false);
    // Announce the start on the V2 stream as well; the route that triggered a
    // manual compaction emits its own (deduplicated in server.ts), and V1
    // callers have no other channel for it.
    this.emit(s.info.directory, { type: "session.compaction.started", properties: { sessionID: s.info.id, reason: "manual" } });
    try {
      await droid.compact();
      const stats = await droid.getContextStats().catch(() => undefined);
      const file = findSessionFile(s.droidSessionId, s.info.directory);
      const written = file === undefined ? undefined : latestCompactionSummary(file);
      // Post-compaction size: the daemon's own context stats when it reports
      // them. Otherwise fall back to the summary's token count Droid recorded
      // in the compaction record - a lower bound that still keeps the context
      // ring from incorrectly showing 0. Never reuse the pre-compaction size.
      const contextTokens = stats !== undefined && stats.used > 0 ? stats.used : (written?.tokens ?? 0);
      if (contextTokens > 0) record.tokens = usageToTokens({ input: contextTokens, output: 0, cacheRead: 0 });
      if (stats !== undefined && Number.isFinite(stats.limit) && stats.limit > 0 && s.model?.modelID) {
        this.recordContextLimit?.(s.model.modelID, stats.limit);
      }
      if (written !== undefined) (s.compactedIds ??= new Set()).add(written.id);
      this.closeCompaction(s, record, card, written?.text ?? "");
    } catch (err) {
      this.failCompaction(s, record, card, err);
      throw err;
    } finally {
      s.manualCompaction = false;
      this.setStatus(s, { type: "idle" });
      this.emit(s.info.directory, { type: "session.idle", properties: { sessionID: s.info.id } });
    }
  }

  /**
   * Droid compacts on its own when the context fills up, usually in the middle of
   * a turn. It announces it with a working-state change and, once the summary is
   * written, `session_compacted`; neither is part of the event stream.
   */
  private onCompactionNotification(s: ManagedSession, inner: Json): void {
    if (s.manualCompaction === true) return;
    if (inner.type === "droid_working_state_changed") {
      if (inner.newState === "compacting_conversation" && s.autoCompaction === undefined) this.beginAutoCompaction(s);
      return;
    }
    const summaryId = typeof inner.summaryId === "string" ? inner.summaryId : "";
    if (summaryId !== "" && s.compactedIds?.has(summaryId) === true) return;
    if (summaryId !== "") (s.compactedIds ??= new Set()).add(summaryId);
    if (s.autoCompaction === undefined) this.beginAutoCompaction(s);
    void this.finishAutoCompaction(s, summaryId);
  }

  private beginAutoCompaction(s: ManagedSession): void {
    const turn = s.turn;
    if (turn !== undefined) {
      // What Droid says after compacting belongs below the compaction marker, as
      // when the history is replayed from disk, so the message in progress ends here.
      turn.message.time.completed = Date.now();
      turn.message.finish = "stop";
      this.emit(s.info.directory, { type: "message.updated", properties: { info: turn.message } });
    }
    const { user, record, card } = this.openCompaction(s, true);
    s.autoCompaction = { record, card };
    // Auto compaction announces its own start on the V2 SSE stream (manual
    // ones are announced by the route that triggered them, with an inputID).
    this.emit(s.info.directory, { type: "session.compaction.started", properties: { sessionID: s.info.id, reason: "auto" } });
    if (turn === undefined) return;
    const next = this.newAssistantMessage(s, user.info.id, Math.max(Date.now(), record.time.created + 1));
    const nextRecord: OCMessageWithParts = { info: next, parts: [] };
    s.messages?.push(nextRecord);
    turn.message = next;
    turn.record = nextRecord;
    this.emit(s.info.directory, { type: "message.updated", properties: { info: next } });
  }

  private async finishAutoCompaction(s: ManagedSession, summaryId: string): Promise<void> {
    const pending = s.autoCompaction;
    if (pending === undefined) return;
    // The record is written around the same moment as the notification.
    let text = "";
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const file = findSessionFile(s.droidSessionId, s.info.directory);
      const written = file === undefined ? undefined : latestCompactionSummary(file);
      if (written !== undefined && (summaryId === "" || written.id === summaryId)) {
        text = written.text;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (s.autoCompaction !== pending) return;
    s.autoCompaction = undefined;
    this.closeCompaction(s, pending.record, pending.card, text);
  }

  /** Resolves once the session's in-flight turn (if any) has finished. */
  async waitForTurn(sessionId: string): Promise<void> {
    await this.sessions.get(sessionId)?.turnDone;
  }

  private newAssistantMessage(s: ManagedSession, parentID: string, created = Date.now()): OCAssistantMessage {
    return {
      id: id("msg"),
      sessionID: s.info.id,
      role: "assistant",
      time: { created },
      parentID,
      modelID: s.model?.modelID ?? "unknown",
      providerID: s.model?.providerID ?? PROVIDER_ID,
      mode: s.agentMode ?? getAgentName(),
      path: { cwd: s.info.directory, root: s.info.directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
  }

  private openTurn(s: ManagedSession, parentID: string): void {
    const assistant = this.newAssistantMessage(s, parentID);
    const record: OCMessageWithParts = { info: assistant, parts: [] };
    s.messages?.push(record);
    s.turn = { message: assistant, record, blocks: new Map(), tools: new Map(), rawNames: new Map(), scripts: new Map() };
    s.turnAbort = new AbortController();
    this.setStatus(s, { type: "busy" });
    this.emit(s.info.directory, { type: "message.updated", properties: { info: assistant } });
  }

  private async runTurn(s: ManagedSession, droid: DroidSession, text: string, parentID: string, media?: PreparedAttachments): Promise<void> {
    this.openTurn(s, parentID);

    let finish = "stop";
    try {
      const hasMedia = media !== undefined && (media.images.length > 0 || media.files.length > 0);
      // Droid rejects an empty prompt, and an attachment alone is a valid message.
      const prompt = text.trim() === "" && hasMedia ? "See the attached file." : text;
      const options = {
        includePartialMessages: true as const,
        ...(media !== undefined && media.images.length > 0 ? { images: media.images } : {}),
        ...(media !== undefined && media.files.length > 0 ? { files: media.files } : {}),
      };
      for await (const ev of droid.stream(prompt, options)) {
        const r = this.onDroidEvent(s, ev as unknown as Json);
        if (r !== undefined) finish = r;
      }
    } catch (err) {
      finish = "error";
      this.emitError(s, err instanceof Error ? err.message : String(err));
    } finally {
      this.finishTurn(s, finish);
    }
  }

  private finishTurn(s: ManagedSession, finish: string): void {
    const turn = s.turn;
    if (turn !== undefined) {
      this.finalizeDanglingTools(s, turn);
      turn.message.time.completed = Date.now();
      turn.message.finish = finish;
      this.emit(s.info.directory, { type: "message.updated", properties: { info: turn.message } });
      s.turn = undefined;
    }
    s.turnAbort = undefined;
    this.cancelPending(s);
    s.info.time.updated = Date.now();
    this.persistMeta(s);
    this.setStatus(s, { type: "idle" });
    this.emit(s.info.directory, { type: "session.idle", properties: { sessionID: s.info.id } });
  }

  /** Returns a finish reason when the event ends the turn. */
  private onDroidEvent(s: ManagedSession, ev: Json): string | undefined {
    const turn = s.turn;
    if (turn === undefined) return undefined;
    switch (ev.type) {
      case "assistant_text_delta":
        this.onBlockDelta(s, turn, "text", ev);
        return undefined;
      case "assistant_text_complete":
        this.onBlockComplete(s, turn, "text", ev);
        return undefined;
      case "thinking_text_delta":
        this.onBlockDelta(s, turn, "reasoning", ev);
        return undefined;
      case "thinking_text_complete":
        this.onBlockComplete(s, turn, "reasoning", ev);
        return undefined;
      case "tool_call_delta":
        this.onToolDelta(s, turn, ev.toolUse as Json | undefined);
        return undefined;
      case "tool_call":
        this.onToolCall(s, turn, String(ev.toolUseId), String(ev.name), (ev.input ?? {}) as Json);
        return undefined;
      case "tool_result":
        this.onToolResult(s, turn, ev);
        return undefined;
      case "assistant":
        this.onAssistantMessage(s, turn, ev.message as Json | undefined);
        return undefined;
      case "session_title_updated": {
        const title = typeof ev.title === "string" ? ev.title : "";
        if (title !== "" && !s.titleLocked && title !== s.info.title) {
          s.info.title = title;
          this.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
        }
        return undefined;
      }
      case "error":
        this.emitError(s, typeof ev.message === "string" ? ev.message : "droid error");
        return "error";
      case "result":
        if (ev.interrupted === true) return "stop";
        if (ev.success === false) {
          const err = ev.error as { message?: string } | null | undefined;
          if (err?.message !== undefined) this.emitError(s, err.message);
          return "error";
        }
        return "stop";
      default:
        return undefined;
    }
  }

  private onBlockDelta(s: ManagedSession, turn: TurnState, kind: "text" | "reasoning", ev: Json): void {
    const text = typeof ev.text === "string" ? ev.text : "";
    const key = `${kind}:${String(ev.messageId)}:${String(ev.blockIndex)}`;
    let part = turn.blocks.get(key);
    if (part === undefined) {
      part = this.newBlockPart(kind, s.info.id, turn.message.id);
      turn.blocks.set(key, part);
      turn.record.parts.push(part);
      this.emitPart(s, part);
    }
    part.text += text;
    this.emitPart(s, part, text);
  }

  private onBlockComplete(s: ManagedSession, turn: TurnState, kind: "text" | "reasoning", ev: Json): void {
    const part = turn.blocks.get(`${kind}:${String(ev.messageId)}:${String(ev.blockIndex)}`);
    if (part === undefined) return;
    if (part.time !== undefined) part.time.end = Date.now();
    this.emitPart(s, part);
    this.emit(s.info.directory, { type: "message.updated", properties: { info: turn.message } });
  }

  /** The full assistant message backfills any block the delta stream skipped. */
  private onAssistantMessage(s: ManagedSession, turn: TurnState, message: Json | undefined): void {
    if (message === undefined || !Array.isArray(message.content)) return;
    const messageId = String(message.id);
    (message.content as Json[]).forEach((block, index) => {
      if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
        if (turn.blocks.has(`text:${messageId}:${index}`)) return;
        const part = this.newBlockPart("text", s.info.id, turn.message.id);
        part.text = block.text;
        if (part.time !== undefined) part.time.end = Date.now();
        turn.blocks.set(`text:${messageId}:${index}`, part);
        turn.record.parts.push(part);
        this.emitPart(s, part, block.text);
      } else if (block.type === "tool_use" && typeof block.id === "string") {
        const outer = outerScriptId(block);
        if (outer !== undefined) turn.scripts.get(outer)?.nested.add(block.id);
        if (!turn.tools.has(block.id) && !turn.scripts.has(block.id)) {
          this.onToolCall(s, turn, block.id, String(block.name), (block.input ?? {}) as Json);
        }
      }
    });
  }

  private newToolPart(s: ManagedSession, turn: TurnState, callID: string, droidName: string): OCToolPart {
    const part: OCToolPart = {
      id: id("prt"),
      sessionID: s.info.id,
      messageID: turn.message.id,
      type: "tool",
      callID,
      tool: mapTool(droidName, {}).tool,
      state: { status: "pending", input: {}, raw: "" },
    };
    turn.tools.set(callID, part);
    turn.record.parts.push(part);
    return part;
  }

  /** Streaming argument snapshots: input grows as Droid parses the call. */
  private onToolDelta(s: ManagedSession, turn: TurnState, toolUse: Json | undefined): void {
    if (toolUse === undefined || typeof toolUse.id !== "string" || toolUse.name === SCRIPT_TOOL) return;
    const rawName = String(toolUse.name);
    turn.rawNames.set(toolUse.id, rawName);
    let part = turn.tools.get(toolUse.id);
    const fresh = part === undefined;
    part ??= this.newToolPart(s, turn, toolUse.id, rawName);
    if (part.state.status !== "pending") return;
    const input = (toolUse.input ?? {}) as Json;
    part.state.raw = JSON.stringify(input);
    part.state.input = input;
    if (fresh) this.emitPart(s, part);
    this.emitPart(s, part);
  }

  private onToolCall(s: ManagedSession, turn: TurnState, callID: string, droidName: string, input: Json): void {
    if (droidName === SCRIPT_TOOL) {
      const known = turn.scripts.get(callID);
      turn.scripts.set(callID, { input, nested: known?.nested ?? new Set() });
      return;
    }
    turn.rawNames.set(callID, droidName);
    const part = turn.tools.get(callID) ?? this.newToolPart(s, turn, callID, droidName);
    const mapped = mapTool(droidName, input);
    part.tool = mapped.tool;
    part.state = { status: "running", input: mapped.input, title: mapped.title, time: { start: Date.now() } };
    this.emitPart(s, part);
    this.emit(s.info.directory, { type: "message.updated", properties: { info: turn.message } });
    const todos = todosOfPart(part);
    if (todos !== undefined) this.emit(s.info.directory, { type: "todo.updated", properties: { sessionID: s.info.id, todos } });
  }

  private onToolResult(s: ManagedSession, turn: TurnState, ev: Json): void {
    const callID = String(ev.toolUseId);
    const script = turn.scripts.get(callID);
    if (script !== undefined && (script.nested.size === 0 || ev.isError === true)) {
      this.onToolCall(s, turn, callID, "script", script.input);
      turn.scripts.delete(callID);
    } else if (script !== undefined) {
      turn.scripts.delete(callID);
      return;
    }
    const part = turn.tools.get(callID);
    if (part === undefined) return;
    const rawName = turn.rawNames.get(callID);
    const text = formatToolOutput(rawName, part.tool, resultText(ev.content));
    const start = part.state.status !== "pending" ? part.state.time.start : Date.now();
    const input = part.state.input;
    part.state =
      ev.isError === true
        ? { status: "error", input, error: text !== "" ? text : `tool ${part.tool} failed`, time: { start, end: Date.now() } }
        : {
            status: "completed",
            input,
            output: text,
            title: part.state.status === "running" ? (part.state.title ?? part.tool) : part.tool,
            metadata: toolMetadata(part.tool, text, input),
            time: { start, end: Date.now() },
          };
    this.emitPart(s, part);
    this.emit(s.info.directory, { type: "message.updated", properties: { info: turn.message } });
  }

  /** Tool parts that never received a result (interrupt, crash) must not spin forever. */
  private finalizeDanglingTools(s: ManagedSession, turn: TurnState): void {
    for (const part of turn.tools.values()) {
      if (part.state.status === "completed" || part.state.status === "error") continue;
      const start = part.state.status === "running" ? part.state.time.start : Date.now();
      part.state = { status: "error", input: part.state.input, error: "run ended without a tool result", time: { start, end: Date.now() } };
      this.emitPart(s, part);
    }
  }

  private newBlockPart(kind: "text" | "reasoning", sessionID: string, messageID: string): OCTextPart | OCReasoningPart {
    const base = { id: id("prt"), sessionID, messageID, text: "", time: { start: Date.now() } };
    return kind === "text" ? { ...base, type: "text" } : { ...base, type: "reasoning" };
  }

  // ------------------------------------------------------------------
  // permissions
  // ------------------------------------------------------------------

  pendingPermissions(): OCPermissionRequest[] {
    return [...this.sessions.values()].flatMap((s) => [...s.pending.values()].map((p) => p.request));
  }

  /** POST /permission/{id}/reply. Returns false when the request is unknown. */
  replyPermission(requestId: string, reply: "once" | "always" | "reject"): boolean {
    for (const s of this.sessions.values()) {
      const p = s.pending.get(requestId);
      if (p === undefined) continue;
      s.pending.delete(requestId);

      let outcome: Outcome;
      if (reply === "reject") {
        outcome = ToolConfirmationOutcome.Cancel;
      } else if (reply === "once") {
        outcome = ToolConfirmationOutcome.ProceedOnce;
      } else {
        if (p.managedShellAlways) {
          for (const pat of p.savePatterns) {
            this.permissionStore?.add({ projectID: p.projectID, action: p.saveAction, resource: pat });
          }
          outcome = ToolConfirmationOutcome.ProceedOnce;
        } else {
          const offered = new Set(p.options.map((o) => o.value));
          if (offered.has(ToolConfirmationOutcome.ProceedAlways)) {
            outcome = ToolConfirmationOutcome.ProceedAlways;
          } else if (offered.has(ToolConfirmationOutcome.ProceedAlwaysTools)) {
            outcome = ToolConfirmationOutcome.ProceedAlwaysTools;
          } else if (offered.has(ToolConfirmationOutcome.ProceedAlwaysServer)) {
            outcome = ToolConfirmationOutcome.ProceedAlwaysServer;
          } else {
            outcome = ToolConfirmationOutcome.ProceedOnce;
          }
        }
      }

      this.emit(s.info.directory, { type: "permission.replied", properties: { sessionID: s.info.id, requestID: requestId, reply } });
      p.resolve(outcome);
      return true;
    }
    return false;
  }

  private onPermission(s: ManagedSession | undefined, params: unknown): Promise<Outcome> {
    if (s === undefined) return Promise.resolve(ToolConfirmationOutcome.Cancel);
    const p = params as { toolUses?: Json[]; options?: Array<{ label: string; value: string }> };
    const uses = (p.toolUses ?? []) as Array<{ toolUse?: Json; confirmationType?: string; details?: Json }>;
    const first = uses[0];
    if (first?.confirmationType === "exit_spec_mode") return this.onPlanApproval(s, first, p.options ?? []);

    const niubash = extractNiubashCommands(uses);
    // Sandbox and Droid Shield violations carry the same command but ask something else,
    // so saved rules neither answer them nor get written from them.
    const rulesApply = niubash.allNiubash && niubash.commands.length > 0 && uses.every(isPlainMcpUse);
    if (rulesApply && this.permissionStore !== undefined) {
      const rules = this.permissionStore.activeForProject(s.info.directory);
      if (niubash.commands.every((cmd) => matchesSavedCommand(cmd, rules, "bash"))) {
        return Promise.resolve(ToolConfirmationOutcome.ProceedOnce);
      }
    }

    const patterns = uses.map((u) => patternOf(u));
    const options = p.options ?? [];
    const optionValues = new Set(options.map((o) => o.value));
    const permission = niubash.allNiubash ? "bash" : allMcpCalls(first?.details) ? "mcp" : permissionName(first?.confirmationType);

    let always: string[] = [];
    if (niubash.allNiubash) {
      if (rulesApply) {
        const suggested = niubash.commands.map((cmd) => {
          const split = splitShellCommands(cmd);
          return split.ambiguous || split.commands.length === 0 ? [] : suggestSavePatterns(cmd);
        });
        if (suggested.every((patterns) => patterns.length > 0)) always = [...new Set(suggested.flat())];
      }
    } else if (optionValues.has(ToolConfirmationOutcome.ProceedAlwaysTools) || optionValues.has(ToolConfirmationOutcome.ProceedAlwaysServer)) {
      const names = uses
        .map((u) => (typeof u.toolUse?.name === "string" ? (u.toolUse.name as string) : ""))
        .filter((n) => n !== "");
      const seen = new Set<string>();
      for (const n of names) {
        if (!seen.has(n)) {
          seen.add(n);
          always.push(n);
        }
      }
    } else if (optionValues.has(ToolConfirmationOutcome.ProceedAlways)) {
      always = patterns.filter((pat) => pat !== "");
    }

    const request: OCPermissionRequest = {
      id: id("per"),
      sessionID: s.info.id,
      permission,
      patterns,
      metadata: { confirmationType: first?.confirmationType, details: first?.details, tools: uses.map((u) => u.toolUse?.name) },
      always,
      ...(typeof first?.toolUse?.id === "string"
        ? { tool: { messageID: s.turn?.message.id ?? "", callID: this.openChamberCallId(s, first.toolUse.id) } }
        : {}),
    };
    return new Promise<Outcome>((resolve) => {
      s.pending.set(request.id, {
        request,
        options,
        resolve,
        managedShellAlways: niubash.allNiubash,
        projectID: s.info.directory,
        saveAction: request.permission,
        savePatterns: request.always,
      });
      this.emit(s.info.directory, { type: "permission.asked", properties: request });
    });
  }

  private openChamberCallId(s: ManagedSession, toolUseId: string): string {
    return s.turn?.tools.get(toolUseId)?.callID ?? toolUseId;
  }

  private cancelPending(s: ManagedSession): void {
    for (const [requestId, p] of [...s.pending]) {
      s.pending.delete(requestId);
      this.emit(s.info.directory, { type: "permission.replied", properties: { sessionID: s.info.id, requestID: requestId, reply: "reject" } });
      p.resolve(ToolConfirmationOutcome.Cancel);
    }
    for (const requestId of [...s.questions.keys()]) this.settleQuestion(s, requestId, undefined);
  }

  // ------------------------------------------------------------------
  // questions: Droid's AskUser tool and plan approval
  // ------------------------------------------------------------------

  pendingQuestions(): OCQuestionRequest[] {
    return [...this.sessions.values()].flatMap((s) => [...s.questions.values()].map((q) => q.request));
  }

  /** POST /question/{id}/reply. Returns false when the request is unknown. */
  replyQuestion(requestId: string, answers: string[][]): boolean {
    for (const s of this.sessions.values()) if (s.questions.has(requestId)) return this.settleQuestion(s, requestId, answers);
    return false;
  }

  /** POST /question/{id}/reject. */
  rejectQuestion(requestId: string): boolean {
    for (const s of this.sessions.values()) if (s.questions.has(requestId)) return this.settleQuestion(s, requestId, undefined);
    return false;
  }

  private settleQuestion(s: ManagedSession, requestId: string, answers: string[][] | undefined): boolean {
    const q = s.questions.get(requestId);
    if (q === undefined) return false;
    s.questions.delete(requestId);
    this.emit(
      s.info.directory,
      answers === undefined
        ? { type: "question.rejected", properties: { sessionID: s.info.id, requestID: requestId } }
        : { type: "question.replied", properties: { sessionID: s.info.id, requestID: requestId, answers } },
    );
    q.resolve(answers);
    return true;
  }

  private ask(s: ManagedSession, questions: OCQuestionInfo[], toolUseId: string | undefined): Promise<string[][] | undefined> {
    const request: OCQuestionRequest = {
      id: id("que"),
      sessionID: s.info.id,
      questions,
      ...(toolUseId !== undefined ? { tool: { messageID: s.turn?.message.id ?? "", callID: this.openChamberCallId(s, toolUseId) } } : {}),
    };
    return new Promise((resolve) => {
      s.questions.set(request.id, { request, resolve });
      this.emit(s.info.directory, { type: "question.asked", properties: request });
    });
  }

  private onAskUser(s: ManagedSession | undefined, params: Parameters<AskUserHandler>[0]): ReturnType<AskUserHandler> {
    if (s === undefined) return Promise.resolve({ cancelled: true, answers: [] });
    const asked = params as unknown as Json;
    const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
    const questions = questionsOf(asked);
    const toolUseId = typeof asked.toolCallId === "string" ? asked.toolCallId : undefined;
    return this.ask(s, questions, toolUseId).then((answers) => {
      if (answers === undefined) return { cancelled: true, answers: [] };
      return {
        answers: questions.map((q, i) => ({
          index: typeof rawQuestions[i]?.index === "number" ? rawQuestions[i]!.index : i + 1,
          question: q.question,
          answer: (answers[i] ?? []).join(", "),
        })),
      };
    });
  }

  /**
   * Leaving plan (spec) mode needs the user's approval, which Droid asks as a
   * permission with the plan attached. It is shown as a question whose options
   * are the ways to proceed; the plan itself is the question text.
   */
  private async onPlanApproval(
    s: ManagedSession,
    use: { toolUse?: Json; details?: Json },
    offered: Array<{ label: string; value: string }>,
  ): Promise<Outcome> {
    // Starting a fresh session from the plan has no counterpart in the UI.
    const choices = offered.filter((o) => !o.value.startsWith("proceed_new_session"));
    if (choices.length === 0) return ToolConfirmationOutcome.Cancel;
    const title = typeof use.details?.title === "string" ? use.details.title : "";
    const plan = typeof use.details?.plan === "string" ? use.details.plan : "";
    const question: OCQuestionInfo = {
      question: [title, plan].filter((t) => t !== "").join("\n\n") || "Approve this plan?",
      header: "Plan approval",
      options: choices.map((o) => ({ label: o.label, description: "" })),
      multiple: false,
      custom: false,
    };
    const answers = await this.ask(s, [question], typeof use.toolUse?.id === "string" ? use.toolUse.id : undefined);
    const picked = answers?.[0]?.[0];
    const choice = choices.find((o) => o.label === picked);
    return choice === undefined ? ToolConfirmationOutcome.Cancel : (choice.value as Outcome);
  }

  // ------------------------------------------------------------------
  // restore: dormant sessions backed by Droid's session files
  // ------------------------------------------------------------------

  private refreshDormantIfStale(s: ManagedSession): void {
    if (!s.dormant) return;
    const file = findSessionFile(s.droidSessionId, s.info.directory);
    if (file === undefined) return;
    const sc = scanSessionFile(file);
    if (sc !== undefined && sc.mtimeMs !== s.fileMtimeMs) this.refreshDormant(s, sc);
  }

  private ensureMessages(s: ManagedSession): OCMessageWithParts[] {
    this.refreshDormantIfStale(s);
    if (s.messages === undefined) {
      const file = findSessionFile(s.droidSessionId, s.info.directory);
      s.messages =
        file === undefined
          ? []
          : parseDroidSessionFile(file, s.info.id, s.info.directory, getAgentName(), s.model ?? { providerID: PROVIDER_ID, modelID: "unknown" }, PROVIDER_ID);
      // Only the newest assistant message gets the size: it is the one the UI reads. A
      // compaction summary last means the recorded call predates it, so leave it empty.
      const last = s.messages.at(-1)?.info;
      const usage = file === undefined ? undefined : readLastCallUsage(file);
      if (last?.role === "assistant" && last.summary !== true && usage !== undefined) {
        // Keep the per-turn reasoning the parser restored from history.
        last.tokens = { ...usageToTokens(usage), reasoning: last.tokens.reasoning };
      }
    }
    return s.messages;
  }

  private reconcileScanned(scanned: ScannedSession[], directoryFilter?: string): void {
    const seenIds = new Set<string>();
    for (const sc of scanned) {
      const ocId = ocIdFor(sc.droidSessionId);
      seenIds.add(ocId);
      const existing = this.sessions.get(ocId);
      if (existing === undefined) {
        this.adopt(sc);
      } else if (existing.dormant && existing.fileMtimeMs !== sc.mtimeMs) {
        this.refreshDormant(existing, sc);
      }
    }
    // Prune dormant sessions whose files were removed outside this adapter (e.g. Factory App).
    for (const [ocId, existing] of [...this.sessions.entries()]) {
      if (!existing.dormant) continue;
      if (directoryFilter !== undefined && !samePath(existing.info.directory, directoryFilter)) continue;
      if (!seenIds.has(ocId)) this.sessions.delete(ocId);
    }
  }

  private ensureScanned(directory: string): void {
    const mtimeMs = droidSessionsMtime(directory);
    if (mtimeMs === undefined) {
      this.reconcileScanned([], directory);
      return;
    }
    const cached = this.scanCache.get(directory);
    if (cached !== undefined && cached.mtimeMs === mtimeMs && Date.now() - cached.at < 2_000) return;
    this.scanCache.set(directory, { mtimeMs, at: Date.now() });
    this.reconcileScanned(scanDroidSessions(directory), directory);
  }

  private ensureAllScanned(): void {
    const mtimeMs = droidSessionsMtime();
    if (mtimeMs === undefined) {
      this.reconcileScanned([]);
      return;
    }
    const cached = this.scanAllCache;
    if (cached !== undefined && cached.mtimeMs === mtimeMs && Date.now() - cached.at < 2_000) return;
    this.scanAllCache = { mtimeMs, at: Date.now() };
    this.reconcileScanned(scanAllDroidSessions());
  }

  private refreshDormant(s: ManagedSession, sc: ScannedSession): void {
    s.info.title = sc.title;
    s.info.time.updated = sc.updated;
    if (sc.archivedAt !== undefined) s.info.time.archived = sc.archivedAt;
    else delete s.info.time.archived;
    s.model = sc.modelId !== undefined ? { providerID: PROVIDER_ID, modelID: sc.modelId } : undefined;
    s.titleLocked = sc.titleManuallySet;
    s.fileMtimeMs = sc.mtimeMs;
    s.messages = undefined;
  }

  private adopt(sc: ScannedSession): ManagedSession {
    const ocId = ocIdFor(sc.droidSessionId);
    const reg = this.store.get(ocId);
    const info: OCSession = {
      id: ocId,
      projectID: sc.directory,
      directory: sc.directory,
      title: sc.title,
      version: ADAPTER_VERSION,
      ...(reg?.metadata !== undefined ? { metadata: reg.metadata } : {}),
      time: {
        created: sc.created,
        updated: sc.updated,
        ...(sc.archivedAt !== undefined ? { archived: sc.archivedAt } : {}),
      },
    };
    const managed: ManagedSession = {
      info,
      droidSessionId: sc.droidSessionId,
      droid: undefined,
      messages: undefined,
      status: { type: "idle" },
      model: sc.modelId !== undefined ? { providerID: PROVIDER_ID, modelID: sc.modelId } : undefined,
      turn: undefined,
      titleLocked: sc.titleManuallySet,
      pending: new Map(),
      questions: new Map(),
      dormant: true,
      fileMtimeMs: sc.mtimeMs,
      turnDone: undefined,
      ...(reg?.pending !== undefined && reg.pending.length > 0 ? { pendingDeliveries: pendingFromStore(reg.pending) } : {}),
    };
    this.sessions.set(ocId, managed);
    return managed;
  }

  /** Resolve a bare session id (e.g. a deep link after restart) straight from disk. */
  private resolveRestored(sessionId: string): ManagedSession | undefined {
    const droidId = droidIdFor(sessionId);
    if (droidId === undefined) return undefined;
    const file = findSessionFile(droidId);
    if (file === undefined) return undefined;
    const sc = scanSessionFile(file, { includeEmpty: true });
    return sc === undefined ? undefined : this.adopt(sc);
  }

  private persistMeta(s: ManagedSession): void {
    const prev = this.store.get(s.info.id);
    this.store.set(s.info.id, {
      droidSessionId: s.droidSessionId,
      directory: s.info.directory,
      ...(s.info.metadata !== undefined ? { metadata: s.info.metadata } : {}),
      ...(prev?.aliases !== undefined ? { aliases: prev.aliases } : {}),
      ...(prev?.publicId !== undefined ? { publicId: prev.publicId } : {}),
    });
  }

  /**
   * Record that a client-supplied session id (`alias`) refers to `ocSessionId`,
   * durably — the alias survives adapter restarts, so Rune keeps resolving the
   * ids it stored before the restart.
   */
  rememberAlias(ocSessionId: string, alias: string): void {
    this.store.rememberAlias(ocSessionId, alias);
  }

  /** Reverse lookup for a client-supplied id recorded via `rememberAlias`. */
  resolveAlias(alias: string): string | undefined {
    return this.store.resolveAlias(alias);
  }

  /** Public id the session reports as (client-requested id), if recorded. */
  getPublicId(ocSessionId: string): string | undefined {
    return this.store.getPublicId(ocSessionId);
  }

  // ------------------------------------------------------------------
  // emit helpers
  // ------------------------------------------------------------------

  private setStatus(s: ManagedSession, status: OCSessionStatus): void {
    s.status = status;
    this.emit(s.info.directory, { type: "session.status", properties: { sessionID: s.info.id, status } });
  }

  private emitPart(s: ManagedSession, part: OCPart, delta?: string): void {
    this.emit(s.info.directory, {
      type: "message.part.updated",
      properties: delta === undefined ? { part } : { part, delta },
    });
  }

  private emitError(s: ManagedSession, message: string): void {
    this.emit(s.info.directory, {
      type: "session.error",
      properties: { sessionID: s.info.id, error: { name: "UnknownError", data: { message } } },
    });
  }
}

function permissionName(confirmationType: string | undefined): string {
  switch (confirmationType) {
    case "exec":
    case "script":
      return "bash";
    case "edit":
    case "create":
    case "apply_patch":
      return "edit";
    case "mcp_tool":
      return "mcp";
    default:
      return confirmationType ?? "tool";
  }
}

/** A `Script` whose nested calls are all MCP tool calls is an MCP permission to the user. */
function allMcpCalls(details: Json | undefined): boolean {
  const calls = details?.calls;
  if (!Array.isArray(calls) || calls.length === 0) return false;
  return (calls as Json[]).every((c) => (c.confirmation as Json | undefined)?.type === "mcp_tool");
}

function isPlainMcpUse(use: { confirmationType?: string; details?: Json }): boolean {
  if (use.confirmationType === "mcp_tool") return true;
  if (use.confirmationType !== "script") return false;
  const calls = use.details?.calls;
  if (!Array.isArray(calls) || calls.length === 0) return false;
  return (calls as Json[]).every((c) => (c.confirmation as Json | undefined)?.type === "mcp_tool" && c.alwaysAsk !== true);
}

export interface ExtractedNiubashCommands {
  allNiubash: boolean;
  commands: string[];
}

/** Extract niubash commands from direct calls or Script-wrapped nested calls. */
export function extractNiubashCommands(uses: Array<{ toolUse?: Json; details?: Json }>): ExtractedNiubashCommands {
  let allNiubash = uses.length > 0;
  const commands: string[] = [];

  for (const u of uses) {
    const toolName = typeof u.toolUse?.name === "string" ? (u.toolUse.name as string) : undefined;
    if (isNiubashExecTool(toolName)) {
      const cmd = (u.toolUse?.input as Json | undefined)?.command;
      if (typeof cmd === "string") commands.push(cmd);
      else allNiubash = false;
      continue;
    }

    const calls = u.details?.calls;
    if (Array.isArray(calls) && calls.length > 0) {
      let sawNiubash = false;
      for (const rawCall of calls as Json[]) {
        const callToolName = typeof rawCall.toolName === "string" ? (rawCall.toolName as string) : undefined;
        const conf = rawCall.confirmation as Json | undefined;
        const confIsNiubash =
          conf?.type === "mcp_tool" && conf.serverName === "niubash" && conf.actualToolName === "niu_exec";
        const isNiubashCall = isNiubashExecTool(callToolName) || confIsNiubash;
        if (isNiubashCall) {
          sawNiubash = true;
          const cmd = (rawCall.toolInput as Json | undefined)?.command;
          if (typeof cmd === "string") commands.push(cmd);
          else allNiubash = false;
        } else {
          allNiubash = false;
        }
      }
      if (!sawNiubash) allNiubash = false;
      continue;
    }

    allNiubash = false;
  }

  return { allNiubash, commands };
}

/** What the permission is about: the command, the file, or the tool name. */
function patternOf(use: { toolUse?: Json; details?: Json }): string {
  const d = use.details ?? {};
  const toolName = typeof use.toolUse?.name === "string" ? (use.toolUse.name as string) : undefined;
  if (isNiubashExecTool(toolName)) {
    const cmd = (use.toolUse?.input as Json | undefined)?.command;
    if (typeof cmd === "string" && cmd !== "") return cmd;
  }
  if (typeof d.fullCommand === "string") return d.fullCommand;
  if (typeof d.filePath === "string") return d.filePath;
  if (Array.isArray(d.calls)) {
    const cmds = (d.calls as Json[])
      .map((c) => {
        const conf = c.confirmation as Json | undefined;
        const cToolName = typeof c.toolName === "string" ? (c.toolName as string) : undefined;
        const confIsNiubash = conf?.type === "mcp_tool" && conf.serverName === "niubash" && conf.actualToolName === "niu_exec";
        if (isNiubashExecTool(cToolName) || confIsNiubash) {
          const cmd = (c.toolInput as Json | undefined)?.command;
          if (typeof cmd === "string" && cmd !== "") return cmd;
        }
        if (typeof conf?.fullCommand === "string") return conf.fullCommand;
        if (typeof conf?.filePath === "string") return conf.filePath;
        return typeof c.toolName === "string" ? c.toolName : "";
      })
      .filter((c) => c !== "");
    if (cmds.length > 0) return cmds.join("; ");
  }
  return typeof use.toolUse?.name === "string" ? use.toolUse.name : "tool";
}
