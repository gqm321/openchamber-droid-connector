/**
 * Minimal OpenCode server API types emitted by the adapter.
 * Shapes mirror @opencode-ai/sdk (v2) generated types — only the fields
 * OpenChamber reads for the M1 chat loop are populated.
 */

export interface OCModelRef {
  providerID: string;
  modelID: string;
}

export interface OCSession {
  id: string;
  projectID: string;
  directory: string;
  parentID?: string;
  title: string;
  version: string;
  /** Free-form client data (OpenChamber stores btw/review links here); replaced wholesale on PATCH. */
  metadata?: Record<string, unknown>;
  time: {
    created: number;
    updated: number;
    compacting?: number;
    /** Epoch ms — presence marks the session archived (SDK v2 session.update). */
    archived?: number;
  };
}

export interface OCUserMessage {
  id: string;
  sessionID: string;
  role: "user";
  time: { created: number };
  agent: string;
  model: OCModelRef;
}

export interface OCAssistantMessage {
  id: string;
  sessionID: string;
  role: "assistant";
  time: { created: number; completed?: number };
  parentID: string;
  modelID: string;
  providerID: string;
  mode: string;
  path: { cwd: string; root: string };
  cost: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  finish?: string;
  /** OpenCode marks the assistant message that carries a compaction summary. */
  summary?: boolean;
  error?: { name: string; data: { message: string } };
}

export type OCMessage = OCUserMessage | OCAssistantMessage;

export interface OCTextPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: "text";
  text: string;
  time?: { start: number; end?: number };
}

export interface OCReasoningPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: "reasoning";
  text: string;
  time?: { start: number; end?: number };
}

/**
 * Tool call part (M2). `state` mirrors @opencode-ai/sdk v2 (1.18.31)
 * `ToolState` exactly — a discriminated union on `.status` with
 * input/output/title living inside the state object (verified against the
 * locally installed dist/v2/gen/types.gen.d.ts).
 */
export interface OCToolStatePending {
  status: "pending";
  input: Record<string, unknown>;
  raw: string;
}

export interface OCToolStateRunning {
  status: "running";
  input: Record<string, unknown>;
  title?: string;
  metadata?: Record<string, unknown>;
  time: { start: number };
}

export interface OCToolStateCompleted {
  status: "completed";
  input: Record<string, unknown>;
  output: string;
  title: string;
  metadata: Record<string, unknown>;
  time: { start: number; end: number };
}

export interface OCToolStateError {
  status: "error";
  input: Record<string, unknown>;
  error: string;
  metadata?: Record<string, unknown>;
  time: { start: number; end: number };
}

export type OCToolState = OCToolStatePending | OCToolStateRunning | OCToolStateCompleted | OCToolStateError;

export interface OCToolPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: "tool";
  callID: string;
  tool: string;
  state: OCToolState;
}

export interface OCTodo {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  priority: "high" | "medium" | "low";
}

/** Marks the user message that triggered a compaction (OpenChamber shows it as /compact). */
export interface OCCompactionPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: "compaction";
  auto: boolean;
}

/** An attachment on a user message; `url` is a data URL for uploads. */
export interface OCFilePart {
  id: string;
  sessionID: string;
  messageID: string;
  type: "file";
  mime: string;
  filename?: string;
  url: string;
}

export type OCPart = OCTextPart | OCReasoningPart | OCToolPart | OCCompactionPart | OCFilePart;

export interface OCMessageWithParts {
  info: OCMessage;
  parts: OCPart[];
}

export type OCSessionStatus = { type: "idle" } | { type: "busy" } | { type: "retry"; attempt: number; message: string; next: number };

export type OCEvent =
  | { type: "server.connected"; properties: Record<string, unknown> }
  | { type: "session.created"; properties: { info: OCSession } }
  | { type: "session.updated"; properties: { info: OCSession } }
  | { type: "session.deleted"; properties: { info: OCSession } }
  | { type: "session.status"; properties: { sessionID: string; status: OCSessionStatus } }
  | { type: "session.idle"; properties: { sessionID: string } }
  | { type: "session.compacted"; properties: { sessionID: string } }
  | { type: "todo.updated"; properties: { sessionID: string; todos: OCTodo[] } }
  | { type: "session.error"; properties: { sessionID?: string; error?: { name: string; data: { message: string } } } }
  | { type: "message.updated"; properties: { info: OCMessage } }
  | { type: "message.part.updated"; properties: { part: OCPart; delta?: string } }
  | { type: "permission.asked"; properties: OCPermissionRequest }
  | { type: "permission.replied"; properties: { sessionID: string; requestID: string; reply: "once" | "always" | "reject" } }
  | { type: "question.asked"; properties: OCQuestionRequest }
  | { type: "question.replied"; properties: { sessionID: string; requestID: string; answers: string[][] } }
  | { type: "question.rejected"; properties: { sessionID: string; requestID: string } }
  /**
   * Compaction lifecycle (V2 SSE §2.3): auto compaction announces its start
   * (manual ones are announced by the route that triggered them) and any
   * failure is reported instead of leaving the client's card spinning.
   */
  | { type: "session.compaction.started"; properties: { sessionID: string; reason: "auto" | "manual"; inputID?: string } }
  | { type: "session.compaction.failed"; properties: { sessionID: string; reason: "auto" | "manual"; error: { message: string } } }
  /**
   * A running turn was interrupted (POST /abort or shutdown). The translator
   * maps it to `session.execution.interrupted`, so the following `session.idle`
   * finalises the execution instead of reporting success.
   */
  | { type: "session.aborted"; properties: { sessionID: string; reason?: "user" | "shutdown" | "superseded" | "inactivity" } }
  /**
   * The model Droid is actually running changed — either the UI asked for it or Droid
   * changed it on its own side. v2.ts maps this to `session.model.selected`,
   * the only channel OpenChamber has for learning the truth from the server;
   * its picker is otherwise client-local state that happily drifts.
   */
  | { type: "model.changed"; properties: { sessionID: string; model: OCModelRef; previous?: OCModelRef } };

/** Mirrors the SDK's PermissionRequest (permission.asked payload). */
export interface OCPermissionRequest {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always: string[];
  tool?: { messageID: string; callID: string };
}

/** One question of a `question.asked` request (OpenCode's QuestionInfo). */
export interface OCQuestionInfo {
  question: string;
  /** Very short label, at most 30 characters. */
  header: string;
  options: Array<{ label: string; description: string }>;
  multiple?: boolean;
  /** Whether the user may type an answer of their own. */
  custom?: boolean;
}

/** Mirrors the SDK's QuestionRequest (question.asked payload). */
export interface OCQuestionRequest {
  id: string;
  sessionID: string;
  questions: OCQuestionInfo[];
  tool?: { messageID: string; callID: string };
}

export interface OCProject {
  id: string;
  worktree: string;
  vcs?: "git";
  time: { created: number; initialized?: number };
}

/** Incoming prompt body for POST /session/{id}/message and /prompt_async */
export interface OCPromptBody {
  messageID?: string;
  model?: OCModelRef;
  /** Model variant, i.e. the Droid reasoning effort. */
  variant?: string;
  /** OpenCode agent the UI selected; `plan` puts Droid into spec mode. */
  agent?: string;
  noReply?: boolean;
  system?: string;
  parts: Array<{ type: string; text?: string; [key: string]: unknown }>;
}
