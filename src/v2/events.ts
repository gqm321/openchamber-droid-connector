/**
 * V2.6 SSE event state machine (`V2EventTranslator`).
 *
 * Translates the adapter's internal `OCEvent` stream (src/types.ts) plus a few
 * 2.6-only adapter events (inbox/steer, compaction progress, form lifecycle,
 * fork/viewed/agent/instructions) into the granular `session.*` envelopes of
 * `GET /api/event` (docs/v2.6/SSE-EVENTS.md).
 *
 * Contract sources, in priority order:
 *   1. docs/v2.6/opencode-2.6.6-openapi.json component schemas (exact required
 *      fields, additionalProperties:false),
 *   2. docs/v2.6/SSE-EVENTS.md (state-machine invariants),
 *   3. the legacy src/v2.ts translator (call convention: `translate(directory,
 *      event)`, one instance per server).
 *
 * Invariants implemented here:
 *   - `durable.seq` is monotonic per aggregateID and survives `session.idle`;
 *     only `session.deleted` reclaims the aggregate counter.
 *   - `durable.version` is 2 for the five events whose OpenAPI schema encodes
 *     `Event.VersionEncoded_39` (deleted/forked/tool.success/tool.failed/
 *     instructions.updated) and 1 for every other durable event.
 *   - Event ids match `^evt_`, and every data payload reuses the adapter's
 *     already-`^ses` / `^msg_` / `^per` / `^frm_` ids.
 *   - text/reasoning ordinals are per assistantMessageID and per type.
 *   - a tool never gets two terminal events, and dangling tools are failed on
 *     abort / error / idle.
 */

import { randomUUID } from "node:crypto";
import type {
  OCEvent,
  OCMessage,
  OCModelRef,
  OCPart,
  OCPermissionRequest,
  OCQuestionRequest,
  OCSession,
  OCSessionStatus,
} from "../types.js";
import type {
  FormBridgeLike,
  V2Envelope,
  V2FormAnswer,
  V2FormField,
  V2FormInfo,
  V2TokenUsage,
} from "./types.js";

export const V2_EVENT_VERSION = "2.6.6";

/**
 * Durable events whose OpenAPI 2.6.6 schema uses `Event.VersionEncoded_39`
 * (enum [2]). Every other durable event uses `Event.VersionEncoded_49` ([1]).
 * Kept as data so tests pin the exception list instead of trusting a comment.
 */
export const V2_DURABLE_VERSION_2_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.deleted",
  "session.forked",
  "session.tool.success",
  "session.tool.failed",
  "session.instructions.updated",
]);

// ---------------------------------------------------------------------
// `server.connected` first frame + `types` query filtering
// ---------------------------------------------------------------------

/**
 * The first frame of every `/api/event` stream. OpenAPI's
 * `V2Event.server.connected` has no `created` field and forbids extras, so it
 * is deliberately not a `V2Envelope`.
 */
export interface V2ServerConnectedEvent {
  id: string;
  type: "server.connected";
  data: { stream: string };
  location?: { directory: string };
  metadata?: Record<string, unknown> | null;
}

/** Build the `server.connected` first frame with a fresh `data.stream` UUID. */
export function createServerConnectedEvent(directory?: string): V2ServerConnectedEvent {
  return {
    id: `evt_${randomUUID().replaceAll("-", "")}`,
    type: "server.connected",
    data: { stream: randomUUID() },
    ...(directory !== undefined ? { location: { directory } } : {}),
  };
}

/**
 * Parse the `types` query parameter (comma separated and/or repeated).
 * Returns undefined when the subscriber did not restrict types.
 */
export function parseTypesParam(input: URL | URLSearchParams | string | null | undefined): Set<string> | undefined {
  let raw: string[];
  if (input instanceof URL) raw = input.searchParams.getAll("types");
  else if (input instanceof URLSearchParams) raw = input.getAll("types");
  else if (typeof input === "string") raw = [input];
  else raw = [];
  const types = raw
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value !== "");
  return types.length > 0 ? new Set(types) : undefined;
}

/** `server.connected` is always delivered; otherwise the whitelist decides. */
export function allowsEventType(types: ReadonlySet<string> | undefined, type: string): boolean {
  if (type === "server.connected") return true;
  return types === undefined || types.has(type);
}

/** Keep only the frames allowed by a parsed `types` whitelist. */
export function filterV2Frames<T extends { type: string }>(frames: readonly T[], types: ReadonlySet<string> | undefined): T[] {
  return frames.filter((frame) => allowsEventType(types, frame.type));
}

/** Small object wrapper so Phase 2 can keep one filter per SSE connection. */
export class V2EventTypeFilter {
  private constructor(private readonly types: ReadonlySet<string> | undefined) {}

  static fromURL(url: URL): V2EventTypeFilter {
    return new V2EventTypeFilter(parseTypesParam(url));
  }

  static fromTypes(types: Iterable<string> | undefined): V2EventTypeFilter {
    if (types === undefined) return new V2EventTypeFilter(undefined);
    const set = new Set([...types].map((t) => t.trim()).filter((t) => t !== ""));
    return new V2EventTypeFilter(set.size > 0 ? set : undefined);
  }

  get unrestricted(): boolean {
    return this.types === undefined;
  }

  allows(type: string): boolean {
    return allowsEventType(this.types, type);
  }

  filter<T extends { type: string }>(frames: readonly T[]): T[] {
    return filterV2Frames(frames, this.types);
  }
}

// ---------------------------------------------------------------------
// Adapter-only input events (not part of the legacy OCEvent union)
// ---------------------------------------------------------------------

export interface V2SessionAgentSelectedEvent {
  type: "session.agent.selected";
  properties: { sessionID: string; agent: string; previous?: string };
}

export interface V2SessionViewedEvent {
  type: "session.viewed";
  properties: { sessionID: string; idle?: number; time?: number };
}

export interface V2SessionArchivedEvent {
  type: "session.archived";
  properties: { sessionID: string };
}

export interface V2SessionUnarchivedEvent {
  type: "session.unarchived";
  properties: { sessionID: string };
}

export interface V2SessionMetadataUpdatedEvent {
  type: "session.metadata.updated";
  properties: { sessionID: string; metadata: Record<string, unknown> };
}

export interface V2SessionForkedEvent {
  type: "session.forked";
  properties: {
    sessionID: string;
    parentID: string;
    boundary: { type: "before" | "through"; messageID: string };
    instructions?: Record<string, string>;
    instructionEntries?: Array<{ key: string; value: unknown; removed: boolean }>;
  };
}

export interface V2SessionAbortedEvent {
  type: "session.aborted";
  properties: { sessionID: string; reason?: "user" | "shutdown" | "superseded" | "inactivity" };
}

export interface V2SessionInstructionsUpdatedEvent {
  type: "session.instructions.updated";
  properties: { sessionID: string; delta: Record<string, string>; text?: string };
}

export interface V2SessionCompactionStartedEvent {
  type: "session.compaction.started";
  properties: { sessionID: string; reason: "auto" | "manual"; inputID?: string };
}

export interface V2SessionCompactionDeltaEvent {
  type: "session.compaction.delta";
  properties: { sessionID: string; text?: string; delta?: string };
}

export interface V2SessionCompactionEndedEvent {
  type: "session.compaction.ended";
  properties: {
    sessionID: string;
    reason?: "auto" | "manual";
    text?: string;
    cost?: number;
    tokens?: V2TokenUsage;
    model?: { id: string; providerID: string; variant?: string };
  };
}

export interface V2SessionCompactionFailedEvent {
  type: "session.compaction.failed";
  properties: {
    sessionID: string;
    reason?: "auto" | "manual";
    error: unknown;
    inputID?: string;
    cost?: number;
    tokens?: V2TokenUsage;
  };
}

export interface V2SessionInboxEnqueuedEvent {
  type: "session.inbox.enqueued";
  properties: { sessionID: string; inboxID: string; item: Record<string, unknown> };
}

export interface V2SessionInboxDeliveredEvent {
  type: "session.inbox.delivered";
  properties: { sessionID: string; inboxID: string };
}

export interface V2SessionInboxCancelledEvent {
  type: "session.inbox.cancelled";
  properties: { sessionID: string; inboxID: string };
}

export interface V2SessionInboxDeliveryChangedEvent {
  type: "session.inbox.delivery.changed";
  properties: { sessionID: string; inboxID: string; delivery: "steer" | "queue" };
}

export interface V2SessionToolDurableEvent {
  type: "session.tool.durable";
  properties: { sessionID: string; assistantMessageID: string; id: string; data: unknown };
}

export type V2AdapterEvent =
  | V2SessionAgentSelectedEvent
  | V2SessionViewedEvent
  | V2SessionArchivedEvent
  | V2SessionUnarchivedEvent
  | V2SessionMetadataUpdatedEvent
  | V2SessionForkedEvent
  | V2SessionAbortedEvent
  | V2SessionInstructionsUpdatedEvent
  | V2SessionCompactionStartedEvent
  | V2SessionCompactionDeltaEvent
  | V2SessionCompactionEndedEvent
  | V2SessionCompactionFailedEvent
  | V2SessionInboxEnqueuedEvent
  | V2SessionInboxDeliveredEvent
  | V2SessionInboxCancelledEvent
  | V2SessionInboxDeliveryChangedEvent
  | V2SessionToolDurableEvent;

/** Everything `translate()` accepts: the legacy OCEvent union plus 2.6-only events. */
export type V2TranslatorEvent = OCEvent | V2AdapterEvent;

// ---------------------------------------------------------------------
// Translator state
// ---------------------------------------------------------------------

interface SessionSnapshot {
  title?: string;
  archived?: number;
  metadata?: string;
}

interface StepState {
  sessionID: string;
  messageID: string;
  agent: string;
  model: { id: string; providerID: string; variant?: string };
  finish?: string;
  cost: number;
  tokens: V2TokenUsage;
  ended: boolean;
  streamed: boolean;
  firstToken: boolean;
}

interface PartState {
  kind: "text" | "reasoning";
  ordinal: number;
  ended: boolean;
  lastText: string;
}

interface ToolState {
  sessionID: string;
  messageID: string;
  callID: string;
  name: string;
  started: boolean;
  inputEnded: boolean;
  called: boolean;
  ended: boolean;
  raw: string;
  input: Record<string, unknown>;
  lastMetadata?: string;
}

interface CompactionState {
  reason: "auto" | "manual";
  text: string;
}

interface SessionState {
  executionStarted: boolean;
  outcome?: "succeeded" | "interrupted" | "failed";
  step?: StepState;
  parts: Map<string, PartState>;
  counters: Map<string, { text: number; reasoning: number }>;
  tools: Map<string, ToolState>;
  compaction?: CompactionState;
  lastInfo?: SessionSnapshot;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  userMessages: Set<string>;
}

export interface V2EventTranslatorOptions {
  /** Track C's bridge; when absent a contract-shaped fallback form is built. */
  forms?: FormBridgeLike;
  /** Value advertised in `session.created.data.version` (default "2.6.6"). */
  version?: string;
  /** Clock seam for deterministic tests. */
  now?: () => number;
  /** Event-id seam for deterministic tests (must keep the `evt_` prefix). */
  eventID?: () => string;
  /**
   * Phase 2: draw durable seqs from the server-wide shared counter instead of
   * a translator-local one, so route-direct envelopes and translated events
   * stay strictly monotonic per aggregate. When omitted the internal map is
   * used (correct for isolated Track B tests).
   */
  seq?: ((aggregateID: string) => number) | undefined;
  /** Phase 2: counterpart of `seq` — reclaim an aggregate on `session.deleted`. */
  releaseSeq?: ((aggregateID: string) => void) | undefined;
  /**
   * Maps an adapter-internal session id to the id clients see (the id REST
   * reports). A client that created a session with its own id keeps receiving
   * events under that id, so its UI can attribute them; durable aggregate ids
   * are mapped too, keeping one sequence per public session.
   */
  publicId?: ((sessionID: string) => string | undefined) | undefined;
}

/**
 * Stateful v1→v2 event translator. One instance per server; `translate()` is
 * called once per emitted OCEvent and its frames fan out to /api/event
 * subscribers. The legacy call convention `new V2EventTranslator()` and
 * `translate(directory, event)` is preserved.
 */
export class V2EventTranslator {
  private readonly forms: FormBridgeLike | undefined;
  private readonly version: string;
  private readonly now: () => number;
  private readonly eventID: () => string;
  private readonly seq: ((aggregateID: string) => number) | undefined;
  private readonly releaseSeq: ((aggregateID: string) => void) | undefined;
  private readonly publicId: ((sessionID: string) => string | undefined) | undefined;
  /** Per-aggregate durable sequence; survives idle, reclaimed on deleted. */
  private readonly seqs = new Map<string, number>();
  private readonly sessions = new Map<string, SessionState>();
  private readonly formsByRequest = new Map<string, V2FormInfo>();

  constructor(options: V2EventTranslatorOptions = {}) {
    this.forms = options.forms;
    this.version = options.version ?? V2_EVENT_VERSION;
    this.now = options.now ?? (() => Date.now());
    this.eventID = options.eventID ?? (() => `evt_${randomUUID().replaceAll("-", "")}`);
    this.seq = options.seq;
    this.releaseSeq = options.releaseSeq;
    this.publicId = options.publicId;
  }

  /** First frame of an SSE subscription; `data.stream` is a fresh UUID. */
  connected(directory?: string): V2ServerConnectedEvent {
    return createServerConnectedEvent(directory);
  }

  /**
   * Translate one adapter event into zero or more V2 frames.
   *
   * @param directory request/event directory routed into the envelope location
   * @param ev        legacy OCEvent or a 2.6-only adapter event
   * @param types     optional parsed `types` whitelist; when given, returned
   *                  frames are filtered (server.connected is always allowed,
   *                  though this method never emits it)
   */
  translate(directory: string, ev: V2TranslatorEvent, types?: ReadonlySet<string>): V2Envelope[] {
    const frames = this.translateEvent(directory, ev);
    return types === undefined ? frames : filterV2Frames(frames, types);
  }

  private translateEvent(directory: string, ev: V2TranslatorEvent): V2Envelope[] {
    switch (ev.type) {
      // -- transport -------------------------------------------------
      case "server.connected":
        // The SSE endpoint writes connected() itself; it is not derived here.
        return [];

      // -- session lifecycle (§2.1) ---------------------------------
      case "session.created":
        return this.onSessionCreated(directory, ev.properties.info);
      case "session.updated":
        return this.onSessionUpdated(directory, ev.properties.info);
      case "session.deleted":
        return this.onSessionDeleted(directory, ev.properties.info.id);
      case "session.agent.selected":
        return this.onAgentSelected(directory, ev.properties);
      case "session.viewed":
        return this.onViewed(directory, ev.properties);
      case "session.archived":
        return this.onArchived(directory, ev.properties.sessionID, true);
      case "session.unarchived":
        return this.onArchived(directory, ev.properties.sessionID, false);
      case "session.metadata.updated":
        return this.onMetadataUpdated(directory, ev.properties.sessionID, ev.properties.metadata);
      case "session.forked":
        return this.onForked(directory, ev.properties);
      case "session.instructions.updated":
        return this.onInstructionsUpdated(directory, ev.properties);
      case "model.changed":
        return this.onModelChanged(directory, ev.properties);

      // -- execution / steps (§2.2) --------------------------------
      case "session.status":
        return this.onStatus(directory, ev.properties.sessionID, ev.properties.status);
      case "session.idle":
        return this.onIdle(directory, ev.properties.sessionID);
      case "session.error":
        return this.onError(directory, ev.properties.sessionID, ev.properties.error);
      case "session.aborted":
        return this.onAborted(directory, ev.properties);
      case "message.updated":
        return this.onMessageUpdated(directory, ev.properties.info);
      case "message.part.updated":
        return this.onPartUpdated(directory, ev.properties.part, ev.properties.delta);
      case "session.tool.durable":
        return [
          this.frame(
            directory,
            "session.tool.durable",
            {
              sessionID: ev.properties.sessionID,
              assistantMessageID: ev.properties.assistantMessageID,
              id: ev.properties.id,
              data: ev.properties.data,
            },
            ev.properties.sessionID,
          ),
        ];

      // -- compaction / inbox (§2.3) --------------------------------
      case "session.compaction.started":
        return this.onCompactionStarted(directory, ev.properties);
      case "session.compaction.delta":
        return this.onCompactionDelta(directory, ev.properties);
      case "session.compaction.ended":
        return this.onCompactionEnded(directory, ev.properties);
      case "session.compaction.failed":
        return this.onCompactionFailed(directory, ev.properties);
      case "session.compacted":
        return this.onCompacted(directory, ev.properties.sessionID);
      case "session.inbox.enqueued":
        return [
          this.frame(
            directory,
            "session.inbox.enqueued",
            { sessionID: ev.properties.sessionID, inboxID: ev.properties.inboxID, item: ev.properties.item },
            ev.properties.sessionID,
          ),
        ];
      case "session.inbox.delivered":
        return [
          this.frame(
            directory,
            "session.inbox.delivered",
            { sessionID: ev.properties.sessionID, inboxID: ev.properties.inboxID },
            ev.properties.sessionID,
          ),
        ];
      case "session.inbox.cancelled":
        return [
          this.frame(
            directory,
            "session.inbox.cancelled",
            { sessionID: ev.properties.sessionID, inboxID: ev.properties.inboxID },
            ev.properties.sessionID,
          ),
        ];
      case "session.inbox.delivery.changed":
        return [
          this.frame(
            directory,
            "session.inbox.delivery.changed",
            { sessionID: ev.properties.sessionID, inboxID: ev.properties.inboxID, delivery: ev.properties.delivery },
            ev.properties.sessionID,
          ),
        ];

      // -- permission / form (§2.4) --------------------------------
      case "permission.asked":
        return this.onPermissionAsked(directory, ev.properties);
      case "permission.replied":
        return [
          this.frame(directory, "permission.replied", {
            sessionID: ev.properties.sessionID,
            requestID: ev.properties.requestID,
            reply: ev.properties.reply,
          }),
        ];
      case "question.asked":
        return this.onQuestionAsked(directory, ev.properties);
      case "question.replied":
        return this.onQuestionReplied(directory, ev.properties);
      case "question.rejected":
        return this.onQuestionRejected(directory, ev.properties);

      default:
        return [];
    }
  }

  // ------------------------------------------------------------------
  // Session lifecycle
  // ------------------------------------------------------------------

  private onSessionCreated(directory: string, info: OCSession): V2Envelope[] {
    const st = this.state(info.id);
    st.lastInfo = snapshotOf(info);
    const data: Record<string, unknown> = {
      sessionID: info.id,
      projectID: info.projectID,
      location: { directory: info.directory },
      slug: slugFor(info.title, info.id),
      version: this.version,
    };
    const subpath = subpathOf(info.directory);
    if (subpath !== "") data.subpath = subpath;
    if (info.parentID !== undefined) data.parentID = info.parentID;
    if (info.title !== "") data.title = info.title;
    if (info.metadata !== undefined) data.metadata = info.metadata;
    if (st.agent !== undefined) data.agent = st.agent;
    if (st.model !== undefined) data.model = st.model;
    return [this.frame(directory, "session.created", data, info.id)];
  }

  private onSessionUpdated(directory: string, info: OCSession): V2Envelope[] {
    const st = this.state(info.id);
    const previous = st.lastInfo;
    const frames: V2Envelope[] = [];
    if (previous !== undefined) {
      if (previous.title !== info.title) {
        frames.push(this.frame(directory, "session.renamed", { sessionID: info.id, title: info.title }, info.id));
      }
      if (previous.archived !== info.time.archived) {
        frames.push(
          info.time.archived !== undefined
            ? this.frame(directory, "session.archived", { sessionID: info.id }, info.id)
            : this.frame(directory, "session.unarchived", { sessionID: info.id }, info.id),
        );
      }
      const metadata = info.metadata === undefined ? "{}" : safeJson(info.metadata);
      if (previous.metadata !== metadata) {
        frames.push(
          this.frame(
            directory,
            "session.metadata.updated",
            { sessionID: info.id, metadata: info.metadata ?? {} },
            info.id,
          ),
        );
      }
    }
    st.lastInfo = snapshotOf(info);
    return frames;
  }

  private onSessionDeleted(directory: string, sessionID: string): V2Envelope[] {
    // Allocate the durable seq (version 2) before reclaiming the aggregate.
    const frame = this.frame(directory, "session.deleted", { sessionID }, sessionID);
    if (this.releaseSeq !== undefined) this.releaseSeq(sessionID);
    else this.seqs.delete(sessionID);
    this.sessions.delete(sessionID);
    for (const [requestID, form] of [...this.formsByRequest]) {
      if (form.sessionID === sessionID) this.formsByRequest.delete(requestID);
    }
    return [frame];
  }

  private onAgentSelected(directory: string, p: { sessionID: string; agent: string; previous?: string }): V2Envelope[] {
    const st = this.state(p.sessionID);
    const previous = p.previous ?? st.agent;
    st.agent = p.agent;
    const data: Record<string, unknown> = { sessionID: p.sessionID, agent: p.agent };
    if (previous !== undefined && previous !== p.agent) data.previous = previous;
    return [this.frame(directory, "session.agent.selected", data, p.sessionID)];
  }

  private onViewed(directory: string, p: { sessionID: string; idle?: number; time?: number }): V2Envelope[] {
    this.state(p.sessionID);
    const idle = integerOf(p.idle ?? p.time ?? this.now());
    return [this.frame(directory, "session.viewed", { sessionID: p.sessionID, idle }, p.sessionID)];
  }

  private onArchived(directory: string, sessionID: string, archived: boolean): V2Envelope[] {
    const st = this.state(sessionID);
    if (st.lastInfo !== undefined) {
      if (archived) st.lastInfo.archived = this.now();
      else delete st.lastInfo.archived;
    }
    return [this.frame(directory, archived ? "session.archived" : "session.unarchived", { sessionID }, sessionID)];
  }

  private onMetadataUpdated(directory: string, sessionID: string, metadata: Record<string, unknown>): V2Envelope[] {
    const st = this.state(sessionID);
    if (st.lastInfo !== undefined) st.lastInfo.metadata = safeJson(metadata);
    return [this.frame(directory, "session.metadata.updated", { sessionID, metadata }, sessionID)];
  }

  private onForked(directory: string, p: V2SessionForkedEvent["properties"]): V2Envelope[] {
    const data: Record<string, unknown> = {
      sessionID: p.sessionID,
      parentID: p.parentID,
      boundary: p.boundary,
    };
    if (p.instructions !== undefined) data.instructions = p.instructions;
    if (p.instructionEntries !== undefined) data.instructionEntries = p.instructionEntries;
    return [this.frame(directory, "session.forked", data, p.sessionID)];
  }

  private onInstructionsUpdated(directory: string, p: V2SessionInstructionsUpdatedEvent["properties"]): V2Envelope[] {
    const data: Record<string, unknown> = { sessionID: p.sessionID, delta: p.delta };
    if (p.text !== undefined) data.text = p.text;
    return [this.frame(directory, "session.instructions.updated", data, p.sessionID)];
  }

  private onModelChanged(
    directory: string,
    p: { sessionID: string; model: OCModelRef; previous?: OCModelRef; variant?: string; previousVariant?: string },
  ): V2Envelope[] {
    const st = this.state(p.sessionID);
    const model: { id: string; providerID: string; variant?: string } = {
      id: p.model.modelID,
      providerID: p.model.providerID,
      ...(p.variant !== undefined ? { variant: p.variant } : {}),
    };
    const previous: { id: string; providerID: string; variant?: string } | undefined =
      p.previous === undefined
        ? st.model
        : {
            id: p.previous.modelID,
            providerID: p.previous.providerID,
            ...(p.previousVariant !== undefined ? { variant: p.previousVariant } : {}),
          };
    st.model = model;
    const data: Record<string, unknown> = { sessionID: p.sessionID, model };
    if (previous !== undefined) data.previous = previous;
    return [this.frame(directory, "session.model.selected", data, p.sessionID)];
  }

  // ------------------------------------------------------------------
  // Execution / steps
  // ------------------------------------------------------------------

  private onStatus(directory: string, sessionID: string, status: OCSessionStatus): V2Envelope[] {
    const st = this.state(sessionID);
    const frames: V2Envelope[] = [this.frame(directory, "session.status", { sessionID, status })];
    if (status.type === "busy" && !st.executionStarted) {
      st.executionStarted = true;
      delete st.outcome;
      frames.push(this.frame(directory, "session.execution.started", { sessionID }, sessionID));
    }
    return frames;
  }

  private onIdle(directory: string, sessionID: string): V2Envelope[] {
    const st = this.state(sessionID);
    const frames: V2Envelope[] = [];
    if (st.step !== undefined && !st.step.ended) frames.push(...this.finalizeStep(directory, st.step));
    frames.push(...this.failDanglingTools(directory, st, "run ended without a tool result"));
    const outcome = st.outcome;
    const shouldSucceed = outcome !== "interrupted" && outcome !== "failed" && (st.executionStarted || st.step !== undefined);
    if (shouldSucceed) frames.push(this.frame(directory, "session.execution.succeeded", { sessionID }, sessionID));
    frames.push(this.frame(directory, "session.idle", { sessionID }));
    // Runtime state ends here; durable seqs and lastInfo stay until deleted.
    st.executionStarted = false;
    delete st.outcome;
    delete st.step;
    st.parts.clear();
    st.counters.clear();
    st.tools.clear();
    delete st.compaction;
    return frames;
  }

  private onAborted(directory: string, p: { sessionID: string; reason?: "user" | "shutdown" | "superseded" | "inactivity" }): V2Envelope[] {
    const st = this.state(p.sessionID);
    const frames = this.failDanglingTools(directory, st, "execution interrupted");
    frames.push(
      this.frame(
        directory,
        "session.execution.interrupted",
        { sessionID: p.sessionID, reason: p.reason ?? "user" },
        p.sessionID,
      ),
    );
    st.outcome = "interrupted";
    return frames;
  }

  private onError(
    directory: string,
    sessionID: string | undefined,
    error: { name: string; data: { message: string } } | undefined,
  ): V2Envelope[] {
    if (sessionID === undefined) return [];
    const st = this.state(sessionID);
    const structured = toStructuredError(error, "session error");
    const frames: V2Envelope[] = [];
    if (st.step !== undefined && !st.step.ended) {
      st.step.ended = true;
      const data: Record<string, unknown> = {
        sessionID,
        assistantMessageID: st.step.messageID,
        error: structured,
        cost: st.step.cost,
        tokens: st.step.tokens,
      };
      frames.push(this.frame(directory, "session.step.failed", data, sessionID));
    }
    frames.push(...this.failDanglingTools(directory, st, structured.message));
    frames.push(this.frame(directory, "session.execution.failed", { sessionID, error: structured }, sessionID));
    st.outcome = "failed";
    return frames;
  }

  private onMessageUpdated(directory: string, info: OCMessage): V2Envelope[] {
    const st = this.state(info.sessionID);
    if (info.role === "user") {
      st.userMessages.add(info.id);
      return [];
    }
    const frames: V2Envelope[] = [];
    const isNew = st.step === undefined || st.step.messageID !== info.id;
    if (isNew) {
      if (st.step !== undefined && !st.step.ended) frames.push(...this.finalizeStep(directory, st.step));
      const step: StepState = {
        sessionID: info.sessionID,
        messageID: info.id,
        agent: info.mode !== "" ? info.mode : (st.agent ?? "build"),
        model: { id: info.modelID, providerID: info.providerID },
        cost: costOf(info.cost),
        tokens: tokensOf(info.tokens),
        ended: false,
        streamed: false,
        firstToken: false,
      };
      if (info.finish !== undefined) step.finish = info.finish;
      st.step = step;
      frames.push(
        this.frame(
          directory,
          "session.step.started",
          {
            sessionID: info.sessionID,
            assistantMessageID: info.id,
            agent: step.agent,
            model: step.model,
            started: integerOf(info.time.created),
          },
          info.sessionID,
        ),
      );
    } else if (st.step !== undefined) {
      st.step.cost = costOf(info.cost);
      st.step.tokens = tokensOf(info.tokens);
      if (info.finish !== undefined) st.step.finish = info.finish;
    }
    if (st.step !== undefined && !st.step.ended && info.time.completed !== undefined) {
      frames.push(...this.finalizeStep(directory, st.step));
    }
    return frames;
  }

  private finalizeStep(directory: string, step: StepState): V2Envelope[] {
    if (step.ended) return [];
    step.ended = true;
    return [
      this.frame(directory, "session.usage.updated", {
        sessionID: step.sessionID,
        cost: step.cost,
        tokens: step.tokens,
      }),
      this.frame(
        directory,
        "session.step.ended",
        {
          sessionID: step.sessionID,
          assistantMessageID: step.messageID,
          finish: normalizeFinish(step.finish),
          cost: step.cost,
          tokens: step.tokens,
        },
        step.sessionID,
      ),
    ];
  }

  // ------------------------------------------------------------------
  // Text / reasoning / tool parts
  // ------------------------------------------------------------------

  private onPartUpdated(directory: string, part: OCPart, delta?: string): V2Envelope[] {
    if (part.type === "compaction" || part.type === "file") return [];
    const st = this.state(part.sessionID);
    if (st.userMessages.has(part.messageID)) return [];
    if (part.type === "tool") return this.onToolPart(directory, part);
    return this.onTextPart(directory, part, delta);
  }

  private onTextPart(
    directory: string,
    part: Extract<OCPart, { type: "text" | "reasoning" }>,
    delta?: string,
  ): V2Envelope[] {
    const st = this.state(part.sessionID);
    const messageID = part.messageID;
    const kind = part.type;
    const frames: V2Envelope[] = [];
    let ps = st.parts.get(part.id);
    if (ps === undefined) {
      const counters = st.counters.get(messageID) ?? { text: 0, reasoning: 0 };
      const ordinal = kind === "text" ? counters.text++ : counters.reasoning++;
      st.counters.set(messageID, counters);
      ps = { kind, ordinal, ended: false, lastText: "" };
      st.parts.set(part.id, ps);
      frames.push(
        this.frame(
          directory,
          `session.${kind}.started`,
          { sessionID: part.sessionID, assistantMessageID: messageID, ordinal: ps.ordinal },
          part.sessionID,
        ),
      );
    }
    if (ps.ended) return frames;

    const chunk = typeof delta === "string" && delta !== "" ? delta : textGrowth(ps.lastText, part.text);
    if (chunk !== "" && st.step !== undefined && st.step.messageID === messageID) {
      if (!st.step.firstToken) {
        st.step.firstToken = true;
        frames.push(
          this.frame(
            directory,
            "session.step.first-token",
            { sessionID: part.sessionID, assistantMessageID: messageID },
            part.sessionID,
          ),
        );
      }
      if (!st.step.streamed) {
        st.step.streamed = true;
        frames.push(
          this.frame(
            directory,
            "session.step.streamed",
            { sessionID: part.sessionID, assistantMessageID: messageID },
            part.sessionID,
          ),
        );
      }
    }
    ps.lastText = part.text;
    if (chunk !== "") {
      frames.push(
        this.frame(directory, `session.${kind}.delta`, {
          sessionID: part.sessionID,
          assistantMessageID: messageID,
          ordinal: ps.ordinal,
          delta: chunk,
        }),
      );
    }
    if (part.time?.end !== undefined) {
      ps.ended = true;
      frames.push(
        this.frame(
          directory,
          `session.${kind}.ended`,
          { sessionID: part.sessionID, assistantMessageID: messageID, ordinal: ps.ordinal, text: part.text },
          part.sessionID,
        ),
      );
    }
    return frames;
  }

  private onToolPart(directory: string, part: Extract<OCPart, { type: "tool" }>): V2Envelope[] {
    const st = this.state(part.sessionID);
    let ts = st.tools.get(part.callID);
    if (ts === undefined) {
      ts = {
        sessionID: part.sessionID,
        messageID: part.messageID,
        callID: part.callID,
        name: part.tool,
        started: false,
        inputEnded: false,
        called: false,
        ended: false,
        raw: "",
        input: {},
      };
      st.tools.set(part.callID, ts);
    }
    // A tool that already reached a terminal event never emits another one.
    if (ts.ended) return [];
    ts.name = part.tool;
    ts.messageID = part.messageID;
    const frames: V2Envelope[] = [];
    const base = { sessionID: part.sessionID, assistantMessageID: part.messageID, id: part.callID };
    const state = part.state;

    const ensureStarted = (): void => {
      if (ts === undefined || ts.started) return;
      ts.started = true;
      frames.push(this.frame(directory, "session.tool.input.started", { ...base, name: part.tool }, part.sessionID));
    };

    if (state.status === "pending") {
      ensureStarted();
      const raw = state.raw ?? "";
      if (raw.length > ts.raw.length && raw.startsWith(ts.raw)) {
        const chunk = raw.slice(ts.raw.length);
        ts.raw = raw;
        frames.push(this.frame(directory, "session.tool.input.delta", { ...base, delta: chunk }));
      }
      return frames;
    }

    ensureStarted();
    ts.input = asRecord(state.input);
    if (!ts.inputEnded) {
      ts.inputEnded = true;
      frames.push(
        this.frame(
          directory,
          "session.tool.input.ended",
          { ...base, text: ts.raw !== "" ? ts.raw : safeJson(ts.input) },
          part.sessionID,
        ),
      );
    }
    if (!ts.called) {
      ts.called = true;
      frames.push(
        this.frame(directory, "session.tool.called", { ...base, input: ts.input, executed: false }, part.sessionID),
      );
    }

    if (state.status === "running") {
      const metadata = asRecord(state.metadata);
      const serialized = safeJson(metadata);
      if (Object.keys(metadata).length > 0 && serialized !== ts.lastMetadata) {
        ts.lastMetadata = serialized;
        frames.push(this.frame(directory, "session.tool.progress", { ...base, metadata }));
      }
      return frames;
    }

    if (state.status === "completed") {
      ts.ended = true;
      const data: Record<string, unknown> = {
        ...base,
        content: textContent(state.output),
        executed: false,
      };
      const metadata = asRecord(state.metadata);
      if (Object.keys(metadata).length > 0) data.metadata = metadata;
      frames.push(this.frame(directory, "session.tool.success", data, part.sessionID));
    } else if (state.status === "error") {
      ts.ended = true;
      const data: Record<string, unknown> = {
        ...base,
        error: toStructuredError(state.error, `tool ${part.tool} failed`),
        executed: false,
      };
      const metadata = asRecord(state.metadata);
      if (Object.keys(metadata).length > 0) data.metadata = metadata;
      frames.push(this.frame(directory, "session.tool.failed", data, part.sessionID));
    }
    return frames;
  }

  /** Finish every non-terminal tool so the UI never keeps a spinner. */
  private failDanglingTools(directory: string, st: SessionState, reason: string): V2Envelope[] {
    const frames: V2Envelope[] = [];
    for (const ts of st.tools.values()) {
      if (ts.ended) continue;
      ts.ended = true;
      const base = { sessionID: ts.sessionID, assistantMessageID: ts.messageID, id: ts.callID };
      if (!ts.started) {
        ts.started = true;
        frames.push(this.frame(directory, "session.tool.input.started", { ...base, name: ts.name }, ts.sessionID));
      }
      if (!ts.inputEnded) {
        ts.inputEnded = true;
        frames.push(
          this.frame(
            directory,
            "session.tool.input.ended",
            { ...base, text: ts.raw !== "" ? ts.raw : safeJson(ts.input) },
            ts.sessionID,
          ),
        );
      }
      if (!ts.called) {
        ts.called = true;
        frames.push(this.frame(directory, "session.tool.called", { ...base, input: ts.input, executed: false }, ts.sessionID));
      }
      frames.push(
        this.frame(
          directory,
          "session.tool.failed",
          { ...base, error: { type: "AbortedError", message: reason }, executed: false },
          ts.sessionID,
        ),
      );
    }
    return frames;
  }

  // ------------------------------------------------------------------
  // Compaction / inbox
  // ------------------------------------------------------------------

  private onCompactionStarted(directory: string, p: V2SessionCompactionStartedEvent["properties"]): V2Envelope[] {
    const st = this.state(p.sessionID);
    st.compaction = { reason: p.reason, text: "" };
    const data: Record<string, unknown> = { sessionID: p.sessionID, reason: p.reason };
    if (p.inputID !== undefined) data.inputID = p.inputID;
    return [this.frame(directory, "session.compaction.started", data, p.sessionID)];
  }

  private onCompactionDelta(directory: string, p: V2SessionCompactionDeltaEvent["properties"]): V2Envelope[] {
    const st = this.state(p.sessionID);
    const text = p.text ?? p.delta ?? "";
    if (st.compaction !== undefined) st.compaction.text += text;
    return [this.frame(directory, "session.compaction.delta", { sessionID: p.sessionID, text })];
  }

  private onCompactionEnded(directory: string, p: V2SessionCompactionEndedEvent["properties"]): V2Envelope[] {
    const st = this.state(p.sessionID);
    const reason = p.reason ?? st.compaction?.reason ?? "auto";
    const text = p.text ?? st.compaction?.text ?? "";
    const data: Record<string, unknown> = { sessionID: p.sessionID, reason, text };
    if (p.cost !== undefined) data.cost = costOf(p.cost);
    if (p.tokens !== undefined) data.tokens = tokensOf(p.tokens);
    if (p.model !== undefined) data.model = p.model;
    delete st.compaction;
    return [this.frame(directory, "session.compaction.ended", data, p.sessionID)];
  }

  private onCompactionFailed(directory: string, p: V2SessionCompactionFailedEvent["properties"]): V2Envelope[] {
    const st = this.state(p.sessionID);
    const reason = p.reason ?? st.compaction?.reason ?? "auto";
    const data: Record<string, unknown> = {
      sessionID: p.sessionID,
      reason,
      error: toStructuredError(p.error, "compaction failed"),
    };
    if (p.inputID !== undefined) data.inputID = p.inputID;
    if (p.cost !== undefined) data.cost = costOf(p.cost);
    if (p.tokens !== undefined) data.tokens = tokensOf(p.tokens);
    delete st.compaction;
    return [this.frame(directory, "session.compaction.failed", data, p.sessionID)];
  }

  private onCompacted(directory: string, sessionID: string): V2Envelope[] {
    const st = this.state(sessionID);
    const reason = st.compaction?.reason ?? "auto";
    const text = st.compaction?.text ?? "";
    delete st.compaction;
    return [this.frame(directory, "session.compaction.ended", { sessionID, reason, text }, sessionID)];
  }

  // ------------------------------------------------------------------
  // Permission / form
  // ------------------------------------------------------------------

  private onPermissionAsked(directory: string, request: OCPermissionRequest): V2Envelope[] {
    const data: Record<string, unknown> = {
      id: request.id,
      sessionID: request.sessionID,
      action: request.permission,
      resources: request.patterns,
    };
    if (request.always.length > 0) data.save = request.always;
    if (request.metadata !== undefined) data.metadata = request.metadata;
    if (request.tool !== undefined) {
      data.source = { type: "tool", messageID: request.tool.messageID, id: request.tool.callID };
    }
    return [this.frame(directory, "permission.asked", data)];
  }

  private onQuestionAsked(directory: string, request: OCQuestionRequest): V2Envelope[] {
    const built = this.formFor(request, directory);
    // The UI keys form cards by the id it uses for the session; report the
    // public id, like the /form endpoint does.
    const form = { ...built, sessionID: this.publicSessionId(built.sessionID) };
    this.formsByRequest.set(request.id, form);
    return [this.frame(directory, "form.created", { form })];
  }

  private onQuestionReplied(
    directory: string,
    p: { sessionID: string; requestID: string; answers: string[][] },
  ): V2Envelope[] {
    const form = this.formsByRequest.get(p.requestID);
    const formID = form?.id ?? formIDForRequest(p.requestID);
    const fields = form?.fields ?? [];
    const answer: V2FormAnswer = {};
    if (fields.length > 0) {
      fields.forEach((field, index) => {
        answer[field.key] = answerValueFor(field, p.answers[index] ?? []);
      });
    } else {
      p.answers.forEach((values, index) => {
        answer[`q${index}`] = values.length > 1 ? values : (values[0] ?? "");
      });
    }
    this.formsByRequest.delete(p.requestID);
    return [this.frame(directory, "form.replied", { id: formID, sessionID: p.sessionID, answer })];
  }

  private onQuestionRejected(directory: string, p: { sessionID: string; requestID: string }): V2Envelope[] {
    const form = this.formsByRequest.get(p.requestID);
    const formID = form?.id ?? formIDForRequest(p.requestID);
    this.formsByRequest.delete(p.requestID);
    return [this.frame(directory, "form.cancelled", { id: formID, sessionID: p.sessionID })];
  }

  private formFor(request: OCQuestionRequest, directory: string): V2FormInfo {
    if (this.forms !== undefined) {
      try {
        const form = this.forms.toForm(request, directory);
        if (form !== undefined && form !== null) return normalizeForm(form);
      } catch {
        // Fall through to the local conversion; a broken bridge must not drop
        // the question (the user would never see the card).
      }
    }
    return fallbackForm(request);
  }

  // ------------------------------------------------------------------
  // Frame + state helpers
  // ------------------------------------------------------------------

  private state(sessionID: string): SessionState {
    let st = this.sessions.get(sessionID);
    if (st === undefined) {
      st = {
        executionStarted: false,
        parts: new Map(),
        counters: new Map(),
        tools: new Map(),
        userMessages: new Set(),
      };
      this.sessions.set(sessionID, st);
    }
    return st;
  }

  private frame(
    directory: string,
    type: string,
    data: Record<string, unknown>,
    aggregateID?: string,
  ): V2Envelope {
    // One session, one id in the event stream: clients key their tabs by the
    // id REST reports, so translated frames must use the same public id and
    // durable aggregate as the route-direct envelopes.
    if (this.publicId !== undefined) {
      if (typeof data.sessionID === "string") data = { ...data, sessionID: this.publicSessionId(data.sessionID) };
      if (typeof data.parentID === "string") data = { ...data, parentID: this.publicSessionId(data.parentID) };
      aggregateID = aggregateID === undefined ? undefined : this.publicSessionId(aggregateID);
    }
    const frame: V2Envelope = {
      id: this.eventID(),
      created: this.now(),
      type,
      location: { directory },
      data,
    };
    if (aggregateID !== undefined) {
      frame.durable = {
        aggregateID,
        seq: this.seq !== undefined ? this.seq(aggregateID) : this.nextSeq(aggregateID),
        version: V2_DURABLE_VERSION_2_EVENT_TYPES.has(type) ? 2 : 1,
      };
    }
    return frame;
  }

  /** The id clients use for a session; identity when no mapping is configured. */
  private publicSessionId(sessionID: string): string {
    if (this.publicId === undefined) return sessionID;
    try {
      return this.publicId(sessionID) ?? sessionID;
    } catch {
      return sessionID;
    }
  }

  private nextSeq(aggregateID: string): number {
    const seq = (this.seqs.get(aggregateID) ?? 0) + 1;
    this.seqs.set(aggregateID, seq);
    return seq;
  }

  /** Highest seq handed out so far for the aggregate (0 when none). Exposed for tests. */
  lastSeq(aggregateID: string): number {
    return this.seq !== undefined ? 0 : (this.seqs.get(aggregateID) ?? 0);
  }
}

// ---------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------

function snapshotOf(info: OCSession): SessionSnapshot {
  const snapshot: SessionSnapshot = { title: info.title };
  if (info.time.archived !== undefined) snapshot.archived = info.time.archived;
  snapshot.metadata = info.metadata === undefined ? "{}" : safeJson(info.metadata);
  return snapshot;
}

function subpathOf(directory: string): string {
  return directory.replace(/^\/+/, "");
}

function slugFor(title: string | undefined, sessionID: string): string {
  const slug = (title ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (slug !== "") return slug;
  const tail = sessionID.replace(/^ses_/, "").slice(0, 16);
  return tail !== "" ? tail : sessionID;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function safeJson(value: unknown): string {
  try {
    const serialized = JSON.stringify(value ?? {});
    return serialized === undefined ? "" : serialized;
  } catch {
    return "";
  }
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function costOf(value: unknown): number {
  return numberOrZero(value);
}

function integerOf(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 0;
  return Math.min(Math.max(0, n), Number.MAX_SAFE_INTEGER);
}

function tokensOf(value: unknown): V2TokenUsage {
  const tokens = asRecord(value);
  const cache = asRecord(tokens.cache);
  return {
    input: numberOrZero(tokens.input),
    output: numberOrZero(tokens.output),
    reasoning: numberOrZero(tokens.reasoning),
    cache: { read: numberOrZero(cache.read), write: numberOrZero(cache.write) },
  };
}

function normalizeFinish(finish: string | undefined): "stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown" {
  switch (finish) {
    case undefined:
    case "":
    case "stop":
    case "end_turn":
      return "stop";
    case "length":
    case "max_tokens":
      return "length";
    case "tool-calls":
    case "tool_calls":
    case "toolUse":
      return "tool-calls";
    case "content-filter":
    case "content_filter":
      return "content-filter";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

function textGrowth(previous: string, current: string): string {
  if (current === previous) return "";
  if (current.startsWith(previous)) return current.slice(previous.length);
  if (previous === "") return current;
  return "";
}

function textContent(output: string): Array<Record<string, unknown>> {
  // session.tool.success requires content minItems: 1.
  return [{ type: "text", text: output }];
}

function toStructuredError(
  error: unknown,
  fallback: string,
): { type: string; message: string; status?: number; response?: { body: string }; retryAfterMs?: number } {
  const direct = asRecord(error);
  // Already a StructuredError (e.g. forwarded from an adapter event).
  if (typeof direct.type === "string" && typeof direct.message === "string") {
    const out: { type: string; message: string; status?: number; response?: { body: string }; retryAfterMs?: number } = {
      type: direct.type,
      message: direct.message,
    };
    if (typeof direct.status === "number" && Number.isInteger(direct.status) && direct.status >= 100 && direct.status <= 599) {
      out.status = direct.status;
    }
    const response = asRecord(direct.response);
    if (typeof response.body === "string") out.response = { body: response.body };
    if (
      typeof direct.retryAfterMs === "number" &&
      Number.isInteger(direct.retryAfterMs) &&
      direct.retryAfterMs >= 0 &&
      direct.retryAfterMs <= Number.MAX_SAFE_INTEGER
    ) {
      out.retryAfterMs = direct.retryAfterMs;
    }
    return out;
  }
  if (typeof error === "string") return { type: "UnknownError", message: error !== "" ? error : fallback };
  const data = asRecord(direct.data);
  const name = typeof direct.name === "string" && direct.name !== "" ? direct.name : "UnknownError";
  const message =
    typeof data.message === "string" && data.message !== ""
      ? data.message
      : typeof direct.message === "string" && direct.message !== ""
        ? direct.message
        : fallback;
  return { type: name, message };
}

function normalizeForm(form: V2FormInfo): V2FormInfo {
  if (form.fields.length > 0) return form;
  return { ...form, fields: [{ type: "string", key: "response", title: "Response" }] };
}

function fallbackForm(request: OCQuestionRequest): V2FormInfo {
  const fields: V2FormField[] = request.questions.map((question, index) => {
    const key = `q${index}`;
    const options = question.options.map((option) => ({
      value: option.label,
      label: option.label,
      ...(option.description !== "" ? { description: option.description } : {}),
    }));
    const base = {
      key,
      title: question.header !== "" ? question.header : `Question ${index + 1}`,
      description: question.question,
    };
    if (question.multiple === true) {
      return { type: "multiselect", ...base, options, ...(question.custom === true ? { custom: true } : {}) };
    }
    return {
      type: "string",
      ...base,
      ...(options.length > 0 ? { options } : {}),
      ...(question.custom === true ? { custom: true } : {}),
    };
  });
  return {
    id: formIDForRequest(request.id),
    sessionID: request.sessionID,
    title: request.questions[0]?.header !== undefined && request.questions[0].header !== "" ? request.questions[0].header : "Question",
    fields: fields.length > 0 ? fields : [{ type: "string", key: "q0", title: "Response" }],
  };
}

function formIDForRequest(requestID: string): string {
  const tail = requestID.replace(/^[^_]*_/, "").replace(/[^A-Za-z0-9_-]/g, "");
  return `frm_${tail !== "" ? tail : randomUUID().replaceAll("-", "")}`;
}

function answerValueFor(field: V2FormField, values: string[]): string | number | boolean | string[] {
  switch (field.type) {
    case "multiselect":
      return values;
    case "number":
    case "integer": {
      const n = Number(values[0] ?? 0);
      return Number.isFinite(n) ? n : 0;
    }
    case "boolean":
      return values[0] === "true" || values[0] === "1";
    default:
      return values[0] ?? "";
  }
}
