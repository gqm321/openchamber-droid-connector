/**
 * Shared V2.6 contract types and the dependency-injection context for the
 * `src/v2/` route modules (OpenCode 2.6.6 wire protocol, see docs/v2.6/).
 *
 * This file is the Phase 0 contract between the five parallel Track A–E
 * modules: routes and services only depend on the `Like` interfaces below,
 * never on concrete implementations. It is deliberately free of runtime
 * code — implementations live in each track's own files.
 *
 * DTOs mirror `docs/v2.6/opencode-2.6.6-openapi.json` exactly (required
 * fields, no extra properties). They are validation targets for
 * contrib/v26-contract-harness.ts; do not loosen them to make a response
 * serialize more easily.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { DurableSequencerLike } from "./sequencer.js";
import type {
  OCMessageWithParts,
  OCModelRef,
  OCPermissionRequest,
  OCQuestionRequest,
  OCQuestionInfo,
  OCSession,
  OCSessionStatus,
  OCTodo,
} from "../types.js";

// ---------------------------------------------------------------------
// Envelope / SSE frame
// ---------------------------------------------------------------------

/** `durable` bookkeeping of persisted events (per-aggregate monotonic seq). */
export interface V2Durable {
  aggregateID: string;
  seq: number;
  version: 1 | 2;
}

/**
 * The generic SSE frame outer structure of `GET /api/event`. Event type and
 * `data` payload are validated against the OpenAPI `V2Event` anyOf at the
 * contract-test boundary (assertMatchesV2Event), so this stays loose.
 */
export interface V2Envelope {
  id: string;
  created: number;
  type: string;
  location: { directory: string };
  /** Required for the durable events listed in docs/v2.6/SSE-EVENTS.md. */
  durable?: V2Durable;
  metadata?: Record<string, unknown>;
  data: Record<string, unknown>;
}

// ---------------------------------------------------------------------
// Core 2.6.6 DTOs (mirrors of OpenAPI component schemas)
// ---------------------------------------------------------------------

export interface V2LocationRef {
  directory: string;
}

export interface V2TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export interface V2ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface V2SessionTime {
  created: number;
  updated: number;
  busy?: number;
  idle?: number;
  viewed?: number;
  archived?: number;
}

/** `Session.ForkBoundary` — `{ type: "before" | "through", messageID }`. */
export interface V2ForkBoundary {
  type: "before" | "through";
  messageID: string;
}

/** `Session.Info` — required: id, projectID, cost, tokens, time, location. */
export interface V2SessionInfo {
  id: string;
  projectID: string;
  cost: number;
  tokens: V2TokenUsage;
  time: V2SessionTime;
  location: V2LocationRef;
  parentID?: string;
  /** OpenAPI: `fork.boundary` is a `Session.ForkBoundary` object, not a string. */
  fork?: { sessionID: string; boundary: V2ForkBoundary };
  agent?: string;
  model?: V2ModelRef;
  outcome?: "succeeded" | "failed" | "interrupted";
  title?: string;
  subpath?: string;
  metadata?: Record<string, unknown>;
  permissions?: unknown[];
  revert?: Record<string, unknown>;
}

/** `Session.Inbox.User` — the strict `POST /session/{id}/prompt` response. */
export interface V2InboxUser {
  id: string;
  sessionID: string;
  time: { created: number };
  type: "user";
  payload: {
    text: string;
    files?: Array<Record<string, unknown>>;
    agents?: Array<Record<string, unknown>>;
    skills?: Array<Record<string, unknown>>;
    metadata?: Record<string, unknown>;
  };
  delivery: "steer" | "queue";
}

/** `Session.Message.Assistant.Tool` — a tool content block. Strict: no
 * extra `callID`/`tool` properties (that was the old v2.ts bug). */
export interface V2ToolContent {
  type: "tool";
  id: string;
  name: string;
  state: V2ToolState;
  time: { created: number; ran?: number; completed?: number };
  executed?: boolean;
  native?: Record<string, unknown>;
}

export type V2ToolState =
  | { status: "streaming"; input: string }
  | { status: "running"; input: Record<string, unknown>; metadata?: Record<string, unknown> }
  | { status: "completed"; input: Record<string, unknown>; content: Array<V2ToolContentBlock>; metadata?: Record<string, unknown> }
  | { status: "error"; input: Record<string, unknown>; metadata?: Record<string, unknown> };

export type V2ToolContentBlock = { type: "text"; text: string } | { type: "file"; uri: string; mime: string };

export interface V2UserMessageInfo {
  id: string;
  time: { created: number };
  type: "user";
  text?: string;
  files?: Array<Record<string, unknown>>;
  agents?: Array<Record<string, unknown>>;
  skills?: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
}

/** `Session.StructuredError` — OpenAPI 2.6.6's assistant message error shape. */
export interface V2StructuredError {
  type: string;
  message: string;
  status?: number;
  response?: { body: string };
  retryAfterMs?: number;
}

export interface V2AssistantMessageInfo {
  id: string;
  time: { created: number; firstToken?: number; streamed?: number; completed?: number };
  type: "assistant";
  agent: string;
  model: V2ModelRef;
  content: Array<Record<string, unknown>>;
  finish?: string;
  cost?: number;
  tokens?: V2TokenUsage;
  /** `Session.StructuredError` (`{ type, message, … }`), not the legacy `{ name, data }`. */
  error?: V2StructuredError;
}

export type V2MessageInfo = V2UserMessageInfo | V2AssistantMessageInfo;

/** `Provider.Info` — required: id, name, activation, package. */
export interface V2ProviderInfo {
  id: string;
  name: string;
  activation: "auto" | "enabled" | "disabled";
  /** OpenAPI 2.6.6 requires `package` (e.g. "@factory/droid"); omitting it made Rune's picker crash. */
  package: string;
  canonical?: string;
  compatibility?: unknown;
  settings?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

export interface V2ModelCost {
  input: number;
  output: number;
  cache: { read: number; write: number };
}

/** `Model.Info` — required: id, modelID, providerID, name, capabilities,
 * variants, time, cost, status, enabled, limit. */
export interface V2ModelInfo {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  capabilities: { tools: boolean; input: string[]; output: string[] };
  variants: Array<{ id: string; settings?: Record<string, unknown> }>;
  time: { released: number };
  cost: V2ModelCost[];
  status: "alpha" | "beta" | "deprecated" | "active";
  enabled: boolean;
  limit: { context: number; output: number };
}

/** `Agent.Info` — required: id, name, request, mode, hidden, permissions.
 * The legacy `options` field from v2-era agents is illegal in 2.6.6. */
export interface V2AgentInfo {
  id: string;
  name: string;
  request: { settings: Record<string, unknown>; headers: Record<string, string>; body: Record<string, unknown> };
  mode: "subagent" | "primary" | "all";
  hidden: boolean;
  permissions: unknown[];
  model?: V2ModelRef;
  system?: string;
  description?: string;
  color?: string;
}

/** `Permission.Request` — required: id, sessionID, action, resources. */
export interface V2PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: Record<string, unknown>;
  source?: { type: "tool"; messageID: string; id: string };
  message?: string;
}

export type V2FormOption = { value: string; label: string; description?: string };

export type V2FormField =
  | { type: "string"; key: string; title?: string; description?: string; options?: V2FormOption[]; custom?: boolean; default?: string }
  | { type: "multiselect"; key: string; options: V2FormOption[]; custom?: boolean; default?: string[]; title?: string; description?: string }
  | { type: "number"; key: string; title?: string; description?: string }
  | { type: "integer"; key: string; title?: string; description?: string }
  | { type: "boolean"; key: string; title?: string; description?: string };

/** `Form.Answer`: key → string | string[] | number | boolean. */
export type V2FormAnswer = Record<string, string | string[] | number | boolean>;

/** `Form.Info` — required: id (^frm_), sessionID, title, fields. */
export interface V2FormInfo {
  id: string;
  sessionID: string;
  title: string;
  fields: V2FormField[];
  metadata?: Record<string, unknown>;
}

/** `Blob.File` / `Blob.Image` / `Blob.Video` / `Blob.Audio` share this base;
 * `type` selects the variant OpenAPI anyOf branch. */
export interface V2BlobInfo {
  type: "file" | "image" | "video" | "audio";
  id: string;
  mime: string;
  bytes: number;
  time: { created: number; updated: number };
  sessionID?: string | null;
  name?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** `FileSystem.Entry` */
export interface V2FileEntry {
  path: string;
  type: "file" | "directory";
}

/** `FileDiff.Info` */
export interface V2FileDiff {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
}

/** `Vcs.Info` */
export interface V2VcsInfo {
  branch: { current?: string; default?: string };
  provider?: string;
}

/** `UsageLimits.Info` — Factory quota, surfaced in Rune's usage popover. */
export interface V2UsageLimits {
  workspace: { id: string; usageURL: string; name?: string };
  go: {
    rolling: V2UsageMeter;
    weekly: V2UsageMeter;
    monthly: V2UsageMeter;
  };
  budgets: Array<Record<string, unknown>>;
}

export interface V2UsageMeter {
  percent: number;
  limited: boolean;
  resetsAt?: number;
}

/** `Pty` — the plain (non-persistent) PTY object. */
export interface V2PtyInfo {
  id: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  status: "running" | "exited";
  pid: number;
  exitCode?: number;
}

/** `PtyTicket.ConnectToken` — a single-use WebSocket ticket grant. */
export interface V2ConnectToken {
  ticket: string;
  expires_in: number;
}

/** Byte-offset bookkeeping of the persistent PTY ring buffer. */
export interface V2PtyOutput {
  head: number;
  tail: number;
}

/** `PersistentPty.Info` — required: id, title, command, args, cwd, status,
 * pid, sessionID, userTitle, foregroundProcess, size, output. */
export interface V2PersistentPtyInfo {
  id: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  status: "running" | "exited";
  pid: number;
  sessionID: string;
  userTitle: string | null;
  foregroundProcess: string | null;
  size: { cols: number; rows: number };
  output: V2PtyOutput;
  exitCode?: number;
}

/** `PersistentPty.Snapshot` */
export interface V2PtySnapshot {
  info: V2PersistentPtyInfo;
  text: string;
  checkpoint: string;
  cursor: { x: number; y: number };
}

/** `PersistentPty.ReadResult` */
export interface V2PtyReadResult {
  text: string;
  cursor: { x: number; y: number };
  partial?: boolean;
}

// ---------------------------------------------------------------------
// Manager "Like" interfaces — the seams Track A–E are built against
// ---------------------------------------------------------------------

/**
 * Structural subset of `SessionManager` (src/sessions.ts) the v2 routes use.
 * `src/sessions.ts` satisfies this as-is except for the optional Phase 2
 * hooks (`setAgent` / `getSessionAgent`), which server.ts wires then.
 */
export interface ManagedSessionLike {
  info: OCSession;
  status: OCSessionStatus;
  model: OCModelRef | undefined;
  /** The agent the UI last used for a prompt; `plan` = spec mode. */
  agentMode?: string;
  dormant: boolean;
  steered?: Array<{ text: string; id: string }> | undefined;
}

export interface SessionManagerLike {
  create(directory: string, title?: string, parentID?: string): Promise<OCSession>;
  list(directory?: string): OCSession[];
  listAll(): OCSession[];
  get(sessionId: string): ManagedSessionLike | undefined;
  remove(sessionId: string): Promise<boolean>;
  update(
    sessionId: string,
    patch: { title?: string; archived?: number; metadata?: Record<string, unknown> },
  ): Promise<OCSession | undefined>;
  messages(sessionId: string): OCMessageWithParts[] | undefined;
  todos(sessionId: string): OCTodo[] | undefined;
  statuses(): Record<string, OCSessionStatus>;
  abort(sessionId: string, options?: { resume?: boolean }): Promise<boolean>;
  setModel(sessionId: string, ref: OCModelRef, variant?: string): Promise<OCModelRef>;
  prompt(
    sessionId: string,
    text: string,
    model?: OCModelRef,
    noReply?: boolean,
    messageID?: string,
    variant?: string,
    attachments?: Array<{ mime: string; filename?: string; url: string }>,
    agent?: string,
  ): Promise<void>;
  compact(sessionId: string, model?: OCModelRef): Promise<void>;
  fork(sessionId: string, messageID?: string): Promise<OCSession>;
  waitForTurn(sessionId: string): Promise<void>;
  pendingPermissions(): OCPermissionRequest[];
  replyPermission(requestId: string, reply: "once" | "always" | "reject"): boolean;
  pendingQuestions(): OCQuestionRequest[];
  replyQuestion(requestId: string, answers: string[][]): boolean;
  rejectQuestion(requestId: string): boolean;
  /** Phase 2 hooks — present once server.ts/sessions.ts expose them. */
  setAgent?(sessionId: string, agent: string): Promise<void> | void;
  getSessionAgent?(sessionId: string): string | undefined;
  /** Runtime steer/queue entries Droid actually accepted (busy-time prompts). */
  steeredItems?(sessionId: string): Array<{ id: string; text: string }>;
  /** Drop a queued steer entry; false when it was already picked up. */
  cancelSteer?(sessionId: string, messageID: string): boolean;
  /** Prompts parked by `resume:false`, waiting for the next run. */
  pendingDeliveries?(sessionId: string): Array<{ id: string; text: string; delivery: "steer" | "queue" }>;
  /** Cancel a parked prompt before it reaches Droid. */
  cancelPendingDelivery?(sessionId: string, messageID: string): boolean;
  /** Persist that a client-supplied session id refers to `sessionId` (survives restarts). */
  rememberAlias?(sessionId: string, alias: string): void;
  /** Resolve a client-supplied id recorded via `rememberAlias` to the stored id. */
  resolveAlias?(alias: string): string | undefined;
  /** Public id the session reports as (client-requested id), if recorded. */
  getPublicId?(sessionId: string): string | undefined;
}

/** Structural mirror of `Catalog` (src/catalog.ts) — real Catalog satisfies this. */
export interface V2CatalogModel {
  id: string;
  providerID: string;
  name: string;
  capabilities: {
    input: Record<string, boolean>;
    output?: Record<string, boolean>;
  };
  variants?: Record<string, Record<string, unknown>>;
  cost: { input: number; output: number; cache: { read: number; write: number } };
  limit: { context: number; output: number };
}

export interface V2CatalogProvider {
  id: string;
  name: string;
  models: Record<string, V2CatalogModel>;
}

export interface V2Catalog {
  providers: V2CatalogProvider[];
  defaults: Record<string, string>;
  /** The model the agent actually runs (see catalog.ts). */
  default?: { providerID: string; modelID: string };
  efforts?: Record<string, { supported: string[]; default: string }>;
}

/** Track C owns the implementation; Track A/B consume it through this seam. */
export interface FormBridgeLike {
  list(): V2FormInfo[];
  forSession(sessionID: string): V2FormInfo[];
  get(formID: string): V2FormInfo | undefined;
  /** Deliver `Form.Answer` back into `sessions.replyQuestion`; false when unknown/settled. */
  reply(formID: string, answer: V2FormAnswer): boolean;
  /** Cancel a pending form (DELETE /api/session/:id/form/:formID). */
  cancel(formID: string, message?: string): boolean;
  /** Translate a Droid AskUser/Plan request into a `Form.Info` (^frm_ id). */
  toForm(request: OCQuestionRequest, directory: string): V2FormInfo;
  /**
   * `POST /api/session/{id}/form` — register a client-created form.
   * Optional: routes answer 501 when the bridge does not implement it.
   */
  createForm?(
    sessionID: string,
    payload: { id?: string | null; title: string; fields: V2FormField[]; metadata?: Record<string, unknown> },
  ): { ok: true; form: V2FormInfo } | { ok: false; reason: "invalid" | "conflict" };
}

/** Attachment a 2.6.6 client sends on a prompt (`PromptInput.FileAttachment`). */
export interface V2FileAttachment {
  uri: string;
  source?: unknown;
  name?: string;
  description?: string;
}

/** What `resolveAttachments` feeds into `sessions.prompt` (Attachment shape of attachments.ts). */
export interface V2ResolvedAttachment {
  mime: string;
  filename?: string;
  url: string;
}

/** Track C owns the implementation (OCDROID_STATE_DIR/blobs/). */
export interface BlobStoreLike {
  put(name: string, bytes: Buffer, sessionID?: string): Promise<V2BlobInfo>;
  list(): V2BlobInfo[];
  get(blobID: string): V2BlobInfo | undefined;
  read(blobID: string): Buffer | undefined;
  delete(blobID: string): boolean;
  /**
   * Resolve `data:` URLs, `file:` paths (with `?start=&end=` line slices) and
   * uploaded-blob references into the adapter's Attachment format (20 MB cap).
   */
  resolveAttachments(files: V2FileAttachment[], directory: string): Promise<V2ResolvedAttachment[]>;
}

export interface WorktreeSummary {
  directory: string;
  strategy?: string;
}

/** Track D owns the implementation (`git worktree` plumbing). */
export interface WorktreeManagerLike {
  list(projectID: string): Promise<WorktreeSummary[]>;
  create(input: { projectID: string; from?: string; branch?: string; directory?: string; name?: string }): Promise<{ directory: string }>;
  /** Must refuse to remove the main repository directory. */
  remove(projectID: string, directory: string, force: boolean): Promise<void>;
  refresh(projectID: string): Promise<void>;
}

export interface V2PtyCreateInput {
  sessionID: string;
  command?: string;
  args: string[];
  cwd?: string;
  title: string;
  env: Record<string, string>;
  size?: { cols: number; rows: number };
}

export interface V2PtyUpdateInput {
  attachmentID?: string;
  size?: { cols: number; rows: number };
  title?: string | null;
}

/** Track E owns the implementation (node-pty process pool). */
export interface PtyManagerLike {
  create(input: V2PtyCreateInput): V2PersistentPtyInfo;
  listForSession(sessionID: string): V2PersistentPtyInfo[];
  get(ptyID: string): V2PersistentPtyInfo | undefined;
  update(ptyID: string, input: V2PtyUpdateInput): V2PersistentPtyInfo | undefined;
  kill(ptyID: string): Promise<void>;
  snapshot(ptyID: string): V2PtySnapshot | undefined;
  /** Tail of the most recently active terminal of a session, for the UI peek. */
  readLines(sessionID: string, lines: number): V2PtyReadResult | null;
  shutdownAll(): Promise<void>;
}

export interface V2PermissionSavedInfo {
  id: string;
  projectID: string;
  action: string;
  resource: string;
  time: { created: number; updated: number };
}

export interface PermissionStoreLike {
  list(projectID?: string): V2PermissionSavedInfo[];
  activeForProject(projectID: string): V2PermissionSavedInfo[];
  add(input: { projectID: string; action: string; resource: string }): V2PermissionSavedInfo;
  update(
    id: string,
    patch: { action?: string | null; resource?: string | null },
  ): V2PermissionSavedInfo | undefined;
  delete(id: string): boolean;
}

export interface CapabilitiesServiceLike {
  listSkills(directory: string): Promise<
    Array<{
      id: string;
      name: string;
      path: string;
      content: string;
      description?: string;
      autoinvoke?: boolean;
    }>
  >;
  listMcpServers(directory: string): Promise<
    Array<{
      name: string;
      status:
        | { status: "connected" }
        | { status: "pending" }
        | { status: "disabled" }
        | { status: "failed"; error: string }
        | { status: "needs_auth"; error: string };
      title?: string;
      integrationID?: string;
    }>
  >;
  setMcpServerEnabled(directory: string, serverName: string, enabled: boolean): Promise<"ok" | "not_found">;
  notifyDirectoryUpdated(directory: string, serverNames?: string[]): void;
}

// ---------------------------------------------------------------------
// Auth seams (implemented in auth.ts)
// ---------------------------------------------------------------------

/** In-memory single-use ticket store for WebSocket upgrades. */
export interface TicketStore {
  /** Mint a ticket valid for `scope` (typically the pty id) for ttlSec seconds. */
  issue(scope: string, ttlSec: number): string;
  /**
   * Consume a ticket: true exactly once, only for the same scope, only while
   * unexpired. Consumed/expired/foreign-scope tickets never validate again.
   */
  consume(scope: string, ticket: string): boolean;
}

// ---------------------------------------------------------------------
// The context every v2 route module receives
// ---------------------------------------------------------------------

/** A Track sub-router. Return `true` when the request was handled. */
export type V2SubRouter = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  method: string,
  directory: string,
) => Promise<boolean> | boolean;

/** A WebSocket upgrade handler (PTY connects). Return `true` when handled —
 * including "rejected and destroyed". */
export type V2UpgradeHandler = (
  req: IncomingMessage,
  socket: import("node:stream").Duplex,
  head: Buffer,
  url: URL,
) => Promise<boolean> | boolean;

/**
 * The unified read-only context handed to every Track A–E module. Mock it in
 * unit tests; server.ts builds the real one over SessionManager in Phase 2.
 */
export interface V2Context {
  defaultDirectory: string;
  serverUrl: string;
  /** Advertised /api/info version (e.g. "2.6.6"). */
  v2Version: string;
  /** HTTP Basic Auth state + single-use ticket store. */
  auth: import("./auth.js").V2Auth;
  tickets: TicketStore;
  sessions: SessionManagerLike;
  getCatalog: () => Promise<V2Catalog>;
  /**
   * The single per-aggregate `durable.seq` source shared by the SSE
   * translator and every route-level `emitV2Event` producer (Phase 2).
   */
  durableSeq: DurableSequencerLike;
  /** Fan a finished V2 envelope out to the /api/event subscribers. */
  emitV2Event: (directory: string, event: V2Envelope) => void;
  /** Track A–E sub-routers, registered here by Phase 2 assembly. */
  subRouters: V2SubRouter[];
  /** WebSocket upgrade handlers (Track E pty-ws). */
  upgradeHandlers: V2UpgradeHandler[];
  forms: FormBridgeLike;
  blobs: BlobStoreLike;
  worktrees: WorktreeManagerLike;
  ptys: PtyManagerLike;
  permissions?: PermissionStoreLike;
  capabilities?: CapabilitiesServiceLike;
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  readRawBody: (req: IncomingMessage, maxBytes?: number) => Promise<Buffer>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendEmpty: (res: ServerResponse, status?: number) => void;
  /** `{"_tag":"<tag>","message":"<message>"}` per API-CONTRACT §0.1. */
  sendError: (res: ServerResponse, status: number, tag: string, message: string) => void;
}

/** Standard 2.6.6 error tags (API-CONTRACT §0.1). */
export const V2_ERROR_TAGS = {
  unauthorized: "UnauthorizedError",
  forbidden: "ForbiddenError",
  notFound: "NotFoundError",
  invalidRequest: "InvalidRequestError",
  notImplemented: "NotImplementedError",
  unknown: "UnknownError",
} as const;

// ---------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------

export function genV2Id(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

/**
 * Resolve the request location per API-CONTRACT §0.1 priority:
 * `location[directory]` → `directory`/`location` → header → defaultDirectory.
 */
export function directoryOf(url: URL, req: IncomingMessage, defaultDirectory: string): string {
  return (
    url.searchParams.get("location[directory]") ??
    url.searchParams.get("directory") ??
    url.searchParams.get("location") ??
    (req.headers["x-opencode-directory"] as string | undefined) ??
    defaultDirectory
  );
}
