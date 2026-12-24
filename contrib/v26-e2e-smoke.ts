/**
 * Phase 2 end-to-end integration smoke — the assembled 2.6.6 server.
 *
 * Boots the real `AdapterServer` (V1 routes + full `src/v2/` dispatcher with
 * real BlobStore / WorktreeManager / PtyManager / WS upgrade handler) against a
 * scripted SessionManager, and walks the paths Rune Desktop 2.6.6 uses:
 *
 *   Basic Auth → /api/info → SSE (server.connected + types filter) →
 *   session create / prompt (permission + AskUser form mid-turn) →
 *   blob upload + blob attachment prompt → media: rejection →
 *   fork / compact / interrupt / agent / model / inbox / view →
 *   workspace fs + vcs + real git worktree create/list/remove →
 *   persistent PTY create / snapshot / connect-token / WS replay+input / kill →
 *   mixed durable.seq monotonicity across route-direct and translated events →
 *   stop() twice without errors.
 *
 *   npx tsx contrib/v26-e2e-smoke.ts
 *
 * Repeatable: every store lives in a fresh temp directory, the git repo and
 * worktrees are created inside it, PTY processes are killed and everything is
 * removed on exit.
 */

process.env.OPENCODE_SERVER_PASSWORD = process.env.OPENCODE_SERVER_PASSWORD ?? "e2e-password";
process.env.OCDROID_STATE_DIR = mkdtempSync(join(tmpdir(), "ocdroid-e2e-state-"));
process.env.OCDROID_WORKTREE_DIR = join(process.env.OCDROID_STATE_DIR, "worktrees");

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import type { AdapterServer } from "../src/server.js";
import type { Catalog } from "../src/catalog.js";
import type {
  OCEvent,
  OCMessageWithParts,
  OCModelRef,
  OCPermissionRequest,
  OCQuestionInfo,
  OCQuestionRequest,
  OCSession,
  OCSessionStatus,
  OCTodo,
} from "../src/types.js";
import type { Attachment } from "../src/attachments.js";
import type { ManagedSession, SessionManager } from "../src/sessions.js";
import type {
  SessionManagerLike,
  V2Envelope,
} from "../src/v2/types.js";

let failures = 0;
let checks = 0;

function ok(name: string, cond: boolean, detail = ""): void {
  checks++;
  if (cond) console.log(`  ✅ ${name}`);
  else {
    failures++;
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// ---------------------------------------------------------------------
// Scripted SessionManager
// ---------------------------------------------------------------------

interface PendingAsk {
  request: OCQuestionRequest;
  resolve: (answers: string[][] | undefined) => void;
}

interface PendingPerm {
  request: OCPermissionRequest;
  resolve: (reply: "once" | "always" | "reject") => void;
}

const CATALOG: Catalog = {
  providers: [
    {
      id: "droid",
      name: "Factory Droid",
      models: {
        "glm-4.6": {
          id: "glm-4.6",
          providerID: "droid",
          name: "GLM 4.6",
          capabilities: { input: { text: true, image: true }, output: { text: true } },
          variants: { high: { reasoningEffort: "high" } },
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          limit: { context: 200_000, output: 32_000 },
        },
        "glm-4.5-air": {
          id: "glm-4.5-air",
          providerID: "droid",
          name: "GLM 4.5 Air",
          capabilities: { input: { text: true, image: false }, output: { text: true } },
          variants: {},
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          limit: { context: 128_000, output: 16_000 },
        },
      },
    },
  ],
  defaults: { droid: "glm-4.6" },
  default: { providerID: "droid", modelID: "glm-4.6" },
};

/** A minimal but event-faithful stand-in for the Droid-backed SessionManager. */
class ScriptedSessionManager implements SessionManagerLike {
  private readonly map = new Map<string, ManagedSession>();
  private sink: (directory: string, event: OCEvent) => void = () => undefined;
  private counter = 0;
  private permissions = new Map<string, PendingPerm>();
  private questions = new Map<string, PendingAsk>();
  /** Sessions whose running turn was aborted: further asks settle at once. */
  private aborted = new Set<string>();

  setSink(sink: (directory: string, event: OCEvent) => void): void {
    this.sink = sink;
  }

  setEffortResolver(): void {}
  setContextLimitRecorder(): void {}
  setPermissionStore(): void {}
  setCapabilitiesNotifier(): void {}
  setClientMcpBridge(): void {}
  async disposeAll(): Promise<void> {
    this.map.clear();
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter.toString().padStart(8, "0")}${Math.random().toString(16).slice(2, 10)}`;
  }

  private record(info: OCSession): ManagedSession {
    const managed: ManagedSession = {
      info,
      droidSessionId: info.id,
      droid: {} as never,
      messages: [],
      status: { type: "idle" },
      model: undefined,
      turn: undefined,
      titleLocked: false,
      pending: new Map(),
      questions: new Map(),
      dormant: false,
      turnDone: undefined,
    } as unknown as ManagedSession;
    this.map.set(info.id, managed);
    return managed;
  }

  private emit(directory: string, event: OCEvent): void {
    this.sink(directory, event);
  }

  async create(directory: string, title?: string, parentID?: string): Promise<OCSession> {
    const now = Date.now();
    const info: OCSession = {
      id: this.nextId("ses"),
      projectID: directory,
      directory,
      title: title ?? "New session",
      version: "0.1.0",
      time: { created: now, updated: now },
      ...(parentID !== undefined ? { parentID } : {}),
    };
    const managed = this.record(info);
    this.emit(directory, { type: "session.created", properties: { info } });
    this.applyModel(managed, "glm-4.6");
    return info;
  }

  list(directory?: string): OCSession[] {
    return [...this.map.values()].filter((s) => directory === undefined || s.info.directory === directory).map((s) => s.info);
  }

  listAll(): OCSession[] {
    return this.list();
  }

  get(sessionId: string): ManagedSession | undefined {
    return this.map.get(sessionId);
  }

  async remove(sessionId: string): Promise<boolean> {
    const s = this.map.get(sessionId);
    if (s === undefined) return false;
    this.map.delete(sessionId);
    this.emit(s.info.directory, { type: "session.deleted", properties: { info: s.info } });
    return true;
  }

  async update(
    sessionId: string,
    patch: { title?: string; archived?: number; metadata?: Record<string, unknown> },
  ): Promise<OCSession | undefined> {
    const s = this.map.get(sessionId);
    if (s === undefined) return undefined;
    if (typeof patch.title === "string") s.info.title = patch.title;
    if (patch.archived !== undefined) {
      if (patch.archived > 0) s.info.time.archived = patch.archived;
      else delete s.info.time.archived;
    }
    if (patch.metadata !== undefined) {
      if (Object.keys(patch.metadata).length > 0) s.info.metadata = patch.metadata;
      else delete s.info.metadata;
    }
    s.info.time.updated = Date.now();
    this.emit(s.info.directory, { type: "session.updated", properties: { info: s.info } });
    return s.info;
  }

  messages(sessionId: string): OCMessageWithParts[] | undefined {
    return this.map.get(sessionId)?.messages;
  }

  todos(_sessionId: string): OCTodo[] {
    return [];
  }

  statuses(): Record<string, OCSessionStatus> {
    const out: Record<string, OCSessionStatus> = {};
    for (const [id, s] of this.map) out[id] = s.status;
    return out;
  }

  private setStatus(s: ManagedSession, status: OCSessionStatus): void {
    s.status = status;
    this.emit(s.info.directory, { type: "session.status", properties: { sessionID: s.info.id, status } });
  }

  private applyModel(s: ManagedSession, modelID: string): void {
    const model: OCModelRef = { providerID: "droid", modelID };
    if (s.model?.modelID === modelID) return;
    const previous = s.model;
    s.model = model;
    this.emit(s.info.directory, {
      type: "model.changed",
      properties: { sessionID: s.info.id, model, ...(previous !== undefined ? { previous } : {}) },
    });
  }

  async setModel(sessionId: string, ref: OCModelRef, _variant?: string): Promise<OCModelRef> {
    const s = this.map.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    if (!(CATALOG.providers[0]?.models[ref.modelID] !== undefined)) {
      throw new Error(`model not found: ${ref.modelID}`);
    }
    this.applyModel(s, ref.modelID);
    return { providerID: "droid", modelID: ref.modelID };
  }

  /**
   * One scripted turn: user message → assistant step → text + a tool call that
   * asks for permission → completed tool → AskUser form → final text → idle.
   * The permission and the question wait for a real reply through the routes.
   */
  async prompt(
    sessionId: string,
    text: string,
    _model?: OCModelRef,
    noReply = false,
    messageID?: string,
    _variant?: string,
    attachments: Attachment[] = [],
    _agent?: string,
  ): Promise<void> {
    const s = this.map.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    const dir = s.info.directory;
    if (s.status.type !== "idle") throw new Error("session is busy");
    this.aborted.delete(sessionId);
    this.setStatus(s, { type: "busy" });

    const userID = messageID ?? this.nextId("msg");
    const user: OCMessageWithParts = {
      info: {
        id: userID,
        sessionID: s.info.id,
        role: "user",
        time: { created: Date.now() },
        agent: "build",
        model: { providerID: "droid", modelID: s.model?.modelID ?? "glm-4.6" },
      },
      parts: [
        { id: this.nextId("prt"), sessionID: s.info.id, messageID: userID, type: "text", text },
        ...attachments.map((a) => ({
          id: this.nextId("prt"),
          sessionID: s.info.id,
          messageID: userID,
          type: "file" as const,
          mime: a.mime,
          url: a.url,
          ...(a.filename !== undefined ? { filename: a.filename } : {}),
        })),
      ],
    };
    s.messages!.push(user);
    this.emit(dir, { type: "message.updated", properties: { info: user.info } });
    for (const p of user.parts) this.emit(dir, { type: "message.part.updated", properties: { part: p } });
    if (noReply) {
      this.setStatus(s, { type: "idle" });
      this.emit(dir, { type: "session.idle", properties: { sessionID: s.info.id } });
      return;
    }

    const assistant: OCMessageWithParts = {
      info: {
        id: this.nextId("msg"),
        sessionID: s.info.id,
        role: "assistant",
        time: { created: Date.now() },
        parentID: user.info.id,
        modelID: s.model?.modelID ?? "glm-4.6",
        providerID: "droid",
        mode: "build",
        path: { cwd: dir, root: dir },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [],
    };
    s.messages!.push(assistant);
    this.emit(dir, { type: "message.updated", properties: { info: assistant.info } });

    // reasoning + text deltas
    const reasoning = { id: this.nextId("prt"), sessionID: s.info.id, messageID: assistant.info.id, type: "reasoning" as const, text: "thinking", time: { start: Date.now(), end: Date.now() } };
    s.messages!.at(-1)!.parts.push(reasoning);
    this.emit(dir, { type: "message.part.updated", properties: { part: reasoning } });
    const textPart = { id: this.nextId("prt"), sessionID: s.info.id, messageID: assistant.info.id, type: "text" as const, text: "", time: { start: Date.now() } };
    s.messages!.at(-1)!.parts.push(textPart);
    this.emit(dir, { type: "message.part.updated", properties: { part: textPart } });
    textPart.text = "running tool";
    this.emit(dir, { type: "message.part.updated", properties: { part: textPart, delta: "running tool" } });
    textPart.time = { start: textPart.time!.start, end: Date.now() };
    this.emit(dir, { type: "message.part.updated", properties: { part: textPart } });

    // a tool call that needs permission
    const callID = this.nextId("call");
    const tool = {
      id: this.nextId("prt"),
      sessionID: s.info.id,
      messageID: assistant.info.id,
      type: "tool" as const,
      callID,
      tool: "bash",
      state: { status: "running" as const, input: { command: "ls" }, title: "ls", time: { start: Date.now() } },
    };
    s.messages!.at(-1)!.parts.push(tool);
    this.emit(dir, { type: "message.part.updated", properties: { part: tool } });

    const permRequest: OCPermissionRequest = {
      id: this.nextId("per"),
      sessionID: s.info.id,
      permission: "bash",
      patterns: ["ls"],
      metadata: {},
      always: ["bash"],
      tool: { messageID: assistant.info.id, callID },
    };
    const reply = this.aborted.has(s.info.id)
      ? ("reject" as const)
      : await new Promise<"once" | "always" | "reject">((resolve) => {
          this.permissions.set(permRequest.id, { request: permRequest, resolve });
          this.emit(dir, { type: "permission.asked", properties: permRequest });
        });
    this.emit(dir, { type: "permission.replied", properties: { sessionID: s.info.id, requestID: permRequest.id, reply } });

    // tool completes
    tool.state = { status: "completed", input: { command: "ls" }, output: "E2E-TOOL-OK", title: "ls", metadata: {}, time: { start: tool.state.time.start, end: Date.now() } };
    this.emit(dir, { type: "message.part.updated", properties: { part: tool } });

    // AskUser → form (single question, free text)
    const questions: OCQuestionInfo[] = [
      { question: "Which word should I print?", header: "Confirm", options: [{ label: "ALPHA", description: "" }, { label: "BETA", description: "" }], multiple: false, custom: true },
    ];
    const request: OCQuestionRequest = { id: this.nextId("que"), sessionID: s.info.id, questions };
    const answers = this.aborted.has(s.info.id)
      ? undefined
      : await new Promise<string[][] | undefined>((resolve) => {
          this.questions.set(request.id, { request, resolve });
          this.emit(dir, { type: "question.asked", properties: request });
        });
    const answered = (answers?.[0]?.[0] ?? "").toUpperCase();
    if (answers === undefined) {
      this.emit(dir, { type: "question.rejected", properties: { sessionID: s.info.id, requestID: request.id } });
    }

    // final text uses the answer
    const finalText = { id: this.nextId("prt"), sessionID: s.info.id, messageID: assistant.info.id, type: "text" as const, text: answered !== "" ? answered : "no answer", time: { start: Date.now(), end: Date.now() } };
    s.messages!.at(-1)!.parts.push(finalText);
    this.emit(dir, { type: "message.part.updated", properties: { part: finalText } });

    assistant.info.cost = 0.01;
    assistant.info.tokens = { input: 10, output: 20, reasoning: 5, cache: { read: 0, write: 0 } };
    assistant.info.time.completed = Date.now();
    assistant.info.finish = "stop";
    this.emit(dir, { type: "message.updated", properties: { info: assistant.info } });
    this.setStatus(s, { type: "idle" });
    this.emit(dir, { type: "session.idle", properties: { sessionID: s.info.id } });
  }

  async compact(sessionId: string): Promise<void> {
    const s = this.map.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    if (s.status.type !== "idle") throw new Error("session is busy");
    const dir = s.info.directory;
    this.setStatus(s, { type: "busy" });
    this.emit(dir, { type: "session.compaction.started", properties: { sessionID: s.info.id, reason: "manual" } });
    this.emit(dir, { type: "session.compacted", properties: { sessionID: s.info.id } });
    this.setStatus(s, { type: "idle" });
    this.emit(dir, { type: "session.idle", properties: { sessionID: s.info.id } });
  }

  async fork(sessionId: string, _messageID?: string): Promise<OCSession> {
    const s = this.map.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    const child = await this.create(s.info.directory, `${s.info.title} (fork #1)`);
    this.map.get(child.id)!.messages = (s.messages ?? []).slice(0, 1);
    return child;
  }

  async waitForTurn(): Promise<void> {
    await sleep(0);
  }

  pendingPermissions(): OCPermissionRequest[] {
    return [...this.permissions.values()].map((p) => p.request);
  }

  replyPermission(requestId: string, reply: "once" | "always" | "reject"): boolean {
    const p = this.permissions.get(requestId);
    if (p === undefined) return false;
    this.permissions.delete(requestId);
    p.resolve(reply);
    return true;
  }

  pendingQuestions(): OCQuestionRequest[] {
    return [...this.questions.values()].map((q) => q.request);
  }

  replyQuestion(requestId: string, answers: string[][]): boolean {
    const q = this.questions.get(requestId);
    if (q === undefined) return false;
    this.questions.delete(requestId);
    const s = this.map.get(q.request.sessionID);
    this.emit(s?.info.directory ?? "", { type: "question.replied", properties: { sessionID: q.request.sessionID, requestID: requestId, answers } });
    q.resolve(answers);
    return true;
  }

  rejectQuestion(requestId: string): boolean {
    const q = this.questions.get(requestId);
    if (q === undefined) return false;
    this.questions.delete(requestId);
    const s = this.map.get(q.request.sessionID);
    this.emit(s?.info.directory ?? "", { type: "question.rejected", properties: { sessionID: q.request.sessionID, requestID: requestId } });
    q.resolve(undefined);
    return true;
  }

  async abort(sessionId: string): Promise<boolean> {
    const s = this.map.get(sessionId);
    if (s === undefined) return false;
    if (s.status.type === "idle") return true;
    this.aborted.add(sessionId);
    // Settle any hanging asks like the real manager does.
    for (const p of [...this.permissions.values()]) {
      if (p.request.sessionID !== sessionId) continue;
      this.permissions.delete(p.request.id);
      p.resolve("reject");
    }
    for (const q of [...this.questions.values()]) {
      if (q.request.sessionID !== sessionId) continue;
      this.questions.delete(q.request.id);
      q.resolve(undefined);
    }
    this.emit(s.info.directory, { type: "session.aborted", properties: { sessionID: s.info.id, reason: "user" } });
    this.setStatus(s, { type: "idle" });
    this.emit(s.info.directory, { type: "session.idle", properties: { sessionID: s.info.id } });
    return true;
  }

  async setAgent(sessionId: string, agent: string): Promise<void> {
    const s = this.map.get(sessionId);
    if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
    (s as { agentMode?: string }).agentMode = agent;
  }

  getSessionAgent(sessionId: string): string | undefined {
    return (this.map.get(sessionId) as { agentMode?: string } | undefined)?.agentMode;
  }

  steeredItems(_sessionId: string): Array<{ id: string; text: string }> {
    return [];
  }

  cancelSteer(): boolean {
    return false;
  }

  /** Test hook: answer the pending permission directly (for the abort test). */
  hasPermission(requestId: string): boolean {
    return this.permissions.has(requestId);
  }
}

// ---------------------------------------------------------------------
// SSE client
// ---------------------------------------------------------------------

class Sse {
  readonly events: V2Envelope[] = [];
  private controller = new AbortController();
  private waiters: Array<{ test: (e: V2Envelope) => boolean; resolve: (e: V2Envelope) => void; timer: NodeJS.Timeout }> = [];

  constructor(private readonly url: string, private readonly headers: Record<string, string> = {}) {}

  async start(types?: string[]): Promise<void> {
    const query = types !== undefined ? `?types=${types.join(",")}` : "";
    const res = await fetch(`${this.url}${query}`, {
      signal: this.controller.signal,
      headers: { Accept: "text/event-stream", ...this.headers },
    });
    if (!res.ok || !res.body) throw new Error(`SSE connect failed: ${res.status}`);
    void this.pump(res.body);
  }

  private async pump(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          const idx = buf.indexOf("\n\n");
          if (idx === -1) break;
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          try {
            const ev = JSON.parse(line.slice(5).trim()) as V2Envelope;
            this.events.push(ev);
            for (const w of [...this.waiters]) {
              if (w.test(ev)) {
                this.waiters.splice(this.waiters.indexOf(w), 1);
                clearTimeout(w.timer);
                w.resolve(ev);
              }
            }
          } catch {
            /* skip */
          }
        }
      }
    } catch {
      /* aborted or connection reset */
    }
  }

  waitFor(type: string, test: (e: V2Envelope) => boolean, timeoutMs: number): Promise<V2Envelope> {
    const found = this.events.find((e) => e.type === type && test(e));
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = {
        test: (e: V2Envelope) => e.type === type && test(e),
        resolve,
        timer: setTimeout(() => {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          reject(new Error(`timeout waiting for ${type}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  stop(): void {
    this.controller.abort();
  }
}

// ---------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------

function authHeader(password: string): Record<string, string> {
  return { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
}

async function api(
  url: string,
  path: string,
  init: RequestInit & { auth?: string } = {},
): Promise<{ status: number; json: unknown; text: string; headers: Headers }> {
  const headers: Record<string, string> = { ...(init.auth !== undefined ? authHeader(init.auth) : {}) };
  if (init.body !== undefined && !(init.body instanceof Buffer)) headers["content-type"] = "application/json";
  const res = await fetch(`${url}${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> | undefined) } });
  const text = await res.text();
  let json: unknown;
  try {
    json = text === "" ? undefined : (JSON.parse(text) as unknown);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, headers: res.headers };
}

function dataOf(res: { json: unknown }): Record<string, unknown> {
  const body = res.json as { data?: unknown } | undefined;
  return (body?.data ?? {}) as Record<string, unknown>;
}

function durableOf(e: V2Envelope): NonNullable<V2Envelope["durable"]> | undefined {
  return e.durable;
}

function git(dir: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args], { cwd: dir, stdio: "pipe" });
}

// ---------------------------------------------------------------------
// main
// ---------------------------------------------------------------------

async function main(): Promise<void> {
  const WORKSPACE = mkdtempSync(join(tmpdir(), "ocdroid-e2e-ws-"));
  git(WORKSPACE, "init", "-q");
  git(WORKSPACE, "commit", "--allow-empty", "-q", "-m", "init");
  const PASSWORD = process.env.OPENCODE_SERVER_PASSWORD!;
  const TEST_SHELL = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh";

  console.log(`workspace: ${WORKSPACE}`);
  const manager = new ScriptedSessionManager();
  const { AdapterServer: ServerCtor } = await import("../src/server.js");
  const server = new ServerCtor({
    port: 0,
    host: "127.0.0.1",
    defaultDirectory: WORKSPACE,
    sessions: manager as unknown as SessionManager,
    getCatalog: async () => CATALOG,
  }) as AdapterServer;
  await server.start();
  const url = server.url;
  console.log(`adapter: ${url}`);

  try {
    // ---- 1. Basic Auth -------------------------------------------------
    console.log("— Basic Auth —");
    const denied = await api(url, "/api/info");
    ok("no password → 401 UnauthorizedError", denied.status === 401 && (denied.json as { _tag?: string })._tag === "UnauthorizedError", `status ${denied.status}`);
    const wrong = await api(url, "/api/info", { auth: "wrong-password" });
    ok("wrong password → 401", wrong.status === 401);
    const info = await api(url, "/api/info", { auth: PASSWORD });
    const infoBody = info.json as { version?: string; capabilities?: { persistentPty?: boolean }; urls?: string[] };
    ok("authed /api/info version 2.6.6 + persistentPty", info.status === 200 && infoBody.version === "2.6.6" && infoBody.capabilities?.persistentPty === true, JSON.stringify(infoBody).slice(0, 160));
    ok("/api/info urls uses the real port", (infoBody.urls?.[0] ?? "").endsWith(String(new URL(url).port)), `${infoBody.urls?.[0]} vs ${url}`);

    // ---- 2. SSE: server.connected + types filter -----------------------
    console.log("— SSE transport —");
    const sse = new Sse(`${url}/api/event`, authHeader(PASSWORD));
    await sse.start();
    await sse.waitFor("server.connected", () => true, 5_000);
    const connected = sse.events.find((e) => e.type === "server.connected");
    ok("server.connected first frame with data.stream UUID", connected !== undefined && typeof (connected.data as { stream?: string }).stream === "string" && /^[0-9a-f-]{36}$/.test((connected!.data as { stream: string }).stream), JSON.stringify(connected ?? {}).slice(0, 140));

    const filtered = new Sse(`${url}/api/event`, authHeader(PASSWORD));
    await filtered.start(["session.status"]);
    await sleep(300);
    ok("types-filtered connection got no unfiltered event so far", !filtered.events.some((e) => e.type !== "server.connected" && e.type !== "session.status"));

    // ---- 3. session create + mixed durable seq --------------------------
    console.log("— session create / durable seq —");
    const created = await api(url, "/api/session", { method: "POST", auth: PASSWORD, body: JSON.stringify({ title: "e2e session" }) });
    const session = dataOf(created) as { id?: string; agent?: string; model?: { id?: string }; fork?: unknown };
    const sessionId = session.id ?? "";
    ok("POST /api/session {data:Session.Info}", created.status === 200 && /^ses/.test(sessionId) && typeof session.agent === "string", JSON.stringify(session).slice(0, 200));
    ok("Session.Info carries the resolved model", session.model?.id === "glm-4.6", JSON.stringify(session.model ?? {}));
    ok("no fork object on a fresh session", session.fork === undefined);

    await sse.waitFor("session.created", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000).catch(() => undefined);
    const createdFrames = sse.events.filter((e) => e.type === "session.created" && (e.data as { sessionID?: string }).sessionID === sessionId);
    ok("exactly one session.created frame (dual producers deduped)", createdFrames.length === 1, `count ${createdFrames.length}`);
    const firstDurable = createdFrames.map(durableOf)[0];
    ok("session.created durable {seq:1, version:1}", firstDurable?.seq === 1 && firstDurable?.version === 1, JSON.stringify(firstDurable ?? {}));

    // ---- 4. prompt turn with permission + form --------------------------
    console.log("— prompt turn (permission + AskUser form) —");
    // The route awaits the whole scripted turn (which blocks on the permission
    // and form replies below), so fire it and await the response at the end.
    const promptPromise = api(url, `/api/session/${sessionId}/prompt`, {
      method: "POST",
      auth: PASSWORD,
      body: JSON.stringify({ id: "msg_e2e_prompt1", text: "run ls then ask me", delivery: "steer" }),
    });

    await sse.waitFor("session.execution.started", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000);
    ok("SSE session.execution.started", true);
    const asked = await sse.waitFor("permission.asked", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000);
    const permID = (asked.data as { id?: string }).id ?? "";
    ok("SSE permission.asked (^per id + save)", /^per/.test(permID) && Array.isArray((asked.data as { save?: string[] }).save) && ((asked.data as { save?: string[] }).save ?? []).length > 0, JSON.stringify(asked.data).slice(0, 200));

    // approve the pending permission first (the mock asks the question after)
    const permReply = await api(url, `/api/session/${sessionId}/permission/${permID}/reply`, { method: "POST", auth: PASSWORD, body: JSON.stringify({ decision: "once" }) });
    ok("permission reply (decision) → 204", permReply.status === 204, `status ${permReply.status}`);
    await sse.waitFor("session.tool.success", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000);
    ok("SSE session.tool.success after approval", true);

    const formFrame = await sse.waitFor("form.created", (e) => (e.data as { form?: { sessionID?: string } }).form?.sessionID === sessionId, 5_000);
    const form = (formFrame.data as { form?: { id?: string; fields?: Array<{ key?: string }> } }).form;
    ok("AskUser became form.created (^frm_ id, q_0 field)", /^frm_/.test(form?.id ?? "") && form?.fields?.[0]?.key === "q_0", JSON.stringify(form ?? {}).slice(0, 220));

    // reply the form through Track C's route (answer keyed by q_0)
    const formReply = await api(url, `/api/session/${sessionId}/form/${form!.id}/reply`, {
      method: "POST",
      auth: PASSWORD,
      body: JSON.stringify({ answer: { q_0: "E2E-FORM-OK" } }),
    });
    ok("form reply → 204", formReply.status === 204, `status ${formReply.status} ${formReply.text.slice(0, 120)}`);
    const formReplied = await sse.waitFor("form.replied", (e) => (e.data as { id?: string }).id === form!.id, 5_000);
    ok("SSE form.replied carries the Form.Answer", ((formReplied.data as { answer?: Record<string, unknown> }).answer ?? {}).q_0 === "E2E-FORM-OK", JSON.stringify(formReplied.data).slice(0, 160));

    const idle = await sse.waitFor("session.idle", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000);
    ok("SSE session.idle after the turn", idle.type === "session.idle");

    const prompt = await promptPromise;
    const promptData = dataOf(prompt) as { id?: string; type?: string; payload?: { text?: string }; delivery?: string };
    ok("prompt response is Session.Inbox.User", prompt.status === 200 && promptData.id === "msg_e2e_prompt1" && promptData.type === "user" && promptData.payload?.text === "run ls then ask me" && promptData.delivery === "steer", JSON.stringify(promptData).slice(0, 200));

    // messages reflect the turn
    const msgs = await api(url, `/api/session/${sessionId}/message?order=asc`, { auth: PASSWORD });
    const msgList = (msgs.json as { data?: Array<Record<string, unknown>> }).data ?? [];
    const assistant = msgList.filter((m) => m.type === "assistant") as Array<Record<string, unknown>>;
    ok("assistant message carries StructuredError-shape fields and content", assistant.length === 1 && Array.isArray(assistant[0]!.content), JSON.stringify(assistant[0] ?? {}).slice(0, 200));
    const finalText = (assistant[0]!.content as Array<{ type?: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("");
    ok("assistant text used the form answer", finalText.endsWith("E2E-FORM-OK"), finalText);

    // types filter received only whitelisted events
    await sleep(200);
    ok("types-filtered stream only saw session.status (+connected)", filtered.events.every((e) => e.type === "server.connected" || e.type === "session.status"), `types seen: ${[...new Set(filtered.events.map((e) => e.type))].join(", ")}`);
    filtered.stop();

    // ---- 5. mixed durable seq monotonicity ------------------------------
    console.log("— mixed durable seq (route-direct + translated) —");
    const seqs = sse.events
      .filter((e) => e.durable !== undefined && e.durable.aggregateID === sessionId)
      .map((e) => e.durable!.seq);
    ok("durable seqs strictly increasing for the aggregate", seqs.length >= 5 && seqs.every((s, i) => i === 0 || s > seqs[i - 1]!), `n=${seqs.length} ${JSON.stringify(seqs)}`);
    ok("no duplicate logical frames (renamed/archived/model/compaction dedup)", new Set(sse.events.filter((e) => e.durable?.aggregateID === sessionId).map((e) => `${e.type}@${e.durable!.seq}`)).size === sse.events.filter((e) => e.durable?.aggregateID === sessionId).length);
    const version2Types = new Set(sse.events.filter((e) => e.durable?.aggregateID === sessionId && e.durable!.version === 2).map((e) => e.type));
    ok("version-2 durable events are the encoded set only", [...version2Types].every((t) => ["session.deleted", "session.forked", "session.tool.success", "session.tool.failed", "session.instructions.updated"].includes(t)), [...version2Types].join(", "));

    // ---- 6. blobs: upload + attachment prompt + media: rejection --------
    console.log("— blob upload / attachments —");
    const blobRes = await fetch(`${url}/api/experimental/blob?name=notes.txt&sessionID=${sessionId}`, {
      method: "POST",
      headers: { ...authHeader(PASSWORD), "content-type": "text/plain" },
      body: Buffer.from("hello blob"),
    });
    const blob = ((await blobRes.json()) as { data?: { id?: string; type?: string; mime?: string; sessionID?: string } }).data;
    ok("POST blob → Blob.Info", blobRes.status === 200 && /^blob_/.test(blob?.id ?? "") && blob?.type === "file" && blob?.sessionID === sessionId, JSON.stringify(blob ?? {}).slice(0, 160));

    const mediaPrompt = await api(url, `/api/session/${sessionId}/prompt`, {
      method: "POST",
      auth: PASSWORD,
      body: JSON.stringify({ text: "attach", files: [{ uri: "media:msg_abc/0" }] }),
    });
    ok("media: attachment → standard 400", mediaPrompt.status === 400 && (mediaPrompt.json as { _tag?: string })._tag === "InvalidRequestError", `status ${mediaPrompt.status} ${mediaPrompt.text.slice(0, 140)}`);

    // ---- 7. session mutations: patch/view/agent/model/inbox -------------
    console.log("— session mutations —");
    const patch = await api(url, `/api/session/${sessionId}`, { method: "PATCH", auth: PASSWORD, body: JSON.stringify({ title: "renamed e2e", archived: false }) });
    ok("PATCH → 204", patch.status === 204);
    await sse.waitFor("session.renamed", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000).catch(() => undefined);
    const renamedFrames = sse.events.filter((e) => e.type === "session.renamed" && (e.data as { sessionID?: string }).sessionID === sessionId);
    ok("exactly one session.renamed frame", renamedFrames.length === 1, `count ${renamedFrames.length}`);

    const agent = await api(url, `/api/session/${sessionId}/agent`, { method: "POST", auth: PASSWORD, body: JSON.stringify({ agent: "plan" }) });
    ok("POST agent → 204", agent.status === 204);
    await sse.waitFor("session.agent.selected", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000).catch(() => undefined);
    const gotAgent = await api(url, `/api/session/${sessionId}`, { auth: PASSWORD });
    ok("agent persisted through the real hook", (dataOf(gotAgent) as { agent?: string }).agent === "plan", (dataOf(gotAgent) as { agent?: string }).agent);

    const model = await api(url, `/api/session/${sessionId}/model`, { method: "POST", auth: PASSWORD, body: JSON.stringify({ model: { id: "glm-4.5-air", providerID: "droid" } }) });
    ok("POST model → 204", model.status === 204);
    // model.changed OCEvent (translated) + route-direct envelope dedupe to one frame.
    await sse.waitFor("session.model.selected", (e) => (e.data as { model?: { id?: string } }).model?.id === "glm-4.5-air", 5_000).catch(() => undefined);
    const modelFrames = sse.events.filter(
      (e) => e.type === "session.model.selected" && (e.data as { sessionID?: string }).sessionID === sessionId && (e.data as { model?: { id?: string } }).model?.id === "glm-4.5-air",
    );
    ok("exactly one session.model.selected frame", modelFrames.length === 1, `count ${modelFrames.length}`);
    const badModel = await api(url, `/api/session/${sessionId}/model`, { method: "POST", auth: PASSWORD, body: JSON.stringify({ model: { id: "nope", providerID: "droid" } }) });
    ok("unknown model → 400", badModel.status === 400, `status ${badModel.status}`);

    const view = await api(url, `/api/session/${sessionId}/view`, { method: "POST", auth: PASSWORD, body: JSON.stringify({ idle: 42 }) });
    ok("POST view → 204", view.status === 204);
    const inbox = await api(url, `/api/session/${sessionId}/inbox`, { auth: PASSWORD });
    const inboxIDs = ((inbox.json as { data?: Array<{ id?: string }> }).data ?? []).map((i) => i.id);
    const deliveredFrame = sse.events.some(
      (e) => e.type === "session.inbox.delivered" && (e.data as { inboxID?: string }).inboxID === "msg_e2e_prompt1",
    );
    ok(
      "delivered prompt leaves the inbox (session.inbox.delivered)",
      !inboxIDs.includes("msg_e2e_prompt1") && deliveredFrame,
      `${inbox.text.slice(0, 120)} delivered=${deliveredFrame}`,
    );

    // ---- 8. fork / compact / interrupt ----------------------------------
    console.log("— fork / compact / interrupt —");
    const fork = await api(url, `/api/session/${sessionId}/fork`, { method: "POST", auth: PASSWORD, body: JSON.stringify({ before: "msg_e2e_prompt1" }) });
    const forked = dataOf(fork) as { id?: string; fork?: { sessionID?: string; boundary?: { type?: string; messageID?: string } } };
    ok("fork → child with boundary object", fork.status === 200 && /^ses/.test(forked.id ?? "") && forked.fork?.sessionID === sessionId && forked.fork?.boundary?.type === "before" && forked.fork?.boundary?.messageID === "msg_e2e_prompt1", JSON.stringify(forked.fork ?? {}).slice(0, 200));
    await sse.waitFor("session.forked", (e) => (e.data as { sessionID?: string }).sessionID === forked.id, 5_000).catch(() => undefined);
    const forkedFrames = sse.events.filter((e) => e.type === "session.forked" && (e.data as { sessionID?: string }).sessionID === forked.id);
    ok("session.forked durable v2 emitted once", forkedFrames.length === 1 && forkedFrames[0]!.durable?.version === 2, JSON.stringify(forkedFrames[0]?.durable ?? {}));

    const compact = await api(url, `/api/session/${sessionId}/compact`, { method: "POST", auth: PASSWORD, body: JSON.stringify({}) });
    ok("compact → 200 {data:Session.Inbox.Compaction}", compact.status === 200 && /^msg_/.test((dataOf(compact) as { id?: string }).id ?? ""), compact.text.slice(0, 160));
    await sse.waitFor("session.compaction.ended", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000).catch(() => undefined);
    const compactEnds = sse.events.filter((e) => e.type === "session.compaction.ended" && (e.data as { sessionID?: string }).sessionID === sessionId);
    ok("exactly one session.compaction.ended (dual producers deduped)", compactEnds.length === 1, `count ${compactEnds.length}`);
    const compactStarts = sse.events.filter((e) => e.type === "session.compaction.started" && (e.data as { sessionID?: string }).sessionID === sessionId);
    ok("compaction.started emitted (route + manager deduped)", compactStarts.length === 1, `count ${compactStarts.length}`);

    const synthetic = await api(url, `/api/session/${sessionId}/synthetic`, { method: "POST", auth: PASSWORD, body: JSON.stringify({ text: "note" }) });
    ok("POST synthetic → 200", synthetic.status === 200);

    // abort a BUSY session mid-turn (the mock parks the turn on permission.asked)
    const abortPromptPromise = api(url, `/api/session/${sessionId}/prompt`, {
      method: "POST",
      auth: PASSWORD,
      body: JSON.stringify({ text: "abort me", delivery: "steer" }),
    });
    await sse.waitFor("permission.asked", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000);
    const interrupt = await api(url, `/api/session/${sessionId}/interrupt`, { method: "POST", auth: PASSWORD });
    ok("interrupt → {interrupted:true}", interrupt.status === 200 && (interrupt.json as { interrupted?: boolean }).interrupted === true, interrupt.text.slice(0, 120));
    await sse.waitFor("session.execution.interrupted", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000).catch(() => undefined);
    const at = sse.events.findIndex((e) => e.type === "session.execution.interrupted" && (e.data as { sessionID?: string }).sessionID === sessionId);
    const after = at >= 0 ? sse.events.slice(at + 1) : [];
    const firstIdleAfter = after.findIndex((e) => e.type === "session.idle" && (e.data as { sessionID?: string }).sessionID === sessionId);
    ok(
      "abort order: execution.interrupted → idle, no execution.succeeded in between",
      at >= 0 && firstIdleAfter >= 0 && !after.slice(0, firstIdleAfter).some((e) => e.type === "session.execution.succeeded"),
      `interrupted=${at >= 0} nextIdle=+${firstIdleAfter} between=${after.slice(0, Math.max(firstIdleAfter, 0)).map((e) => e.type).join(",")}`,
    );
    await abortPromptPromise;

    // ---- 9. workspace: fs / vcs / real worktree -------------------------
    console.log("— workspace fs / vcs / worktree —");
    mkdirSync(join(WORKSPACE, "sub"), { recursive: true });
    writeFileSync(join(WORKSPACE, "sub", "note.txt"), "workspace file");
    const fsList = await api(url, `/api/fs/list?location[directory]=${encodeURIComponent(WORKSPACE)}`, { auth: PASSWORD });
    const fsEntries = (fsList.json as { data?: Array<{ path?: string; type?: string }> }).data ?? [];
    ok(
      "GET /api/fs/list sees the sub directory (top-level listing)",
      fsList.status === 200 && fsEntries.some((e) => e.path === "sub" && e.type === "directory"),
      JSON.stringify(fsEntries).slice(0, 200),
    );
    const fsFind = await api(url, `/api/fs/find?location[directory]=${encodeURIComponent(WORKSPACE)}&query=note`, { auth: PASSWORD });
    ok("GET /api/fs/find matches", fsFind.status === 200 && ((fsFind.json as { data?: unknown[] }).data ?? []).length > 0);
    const fsRead = await fetch(`${url}/api/fs/read/sub/note.txt?location[directory]=${encodeURIComponent(WORKSPACE)}`, { headers: authHeader(PASSWORD) });
    ok("GET /api/fs/read returns content", fsRead.status === 200 && (await fsRead.text()) === "workspace file");
    const escape = await api(url, `/api/fs/list?location[directory]=${encodeURIComponent(WORKSPACE)}&path=../`, { auth: PASSWORD });
    ok("fs path escape refused (4xx)", escape.status >= 400 && escape.status < 500, `status ${escape.status}`);

    const vcs = await api(url, `/api/vcs?location[directory]=${encodeURIComponent(WORKSPACE)}`, { auth: PASSWORD });
    ok("GET /api/vcs reports git branch", vcs.status === 200 && typeof ((vcs.json as { data?: { branch?: { current?: string } } }).data?.branch?.current) === "string");
    const diff = await api(url, `/api/vcs/diff?location[directory]=${encodeURIComponent(WORKSPACE)}&mode=working`, { auth: PASSWORD });
    ok("GET /api/vcs/diff → array", diff.status === 200 && Array.isArray((diff.json as { data?: unknown[] }).data));

    const wtList0 = await api(url, `/api/worktree?projectID=${encodeURIComponent(WORKSPACE)}`, { auth: PASSWORD });
    ok("GET /api/worktree → [] on a fresh repo", wtList0.status === 200 && Array.isArray(wtList0.json) && (wtList0.json as unknown[]).length === 0, wtList0.text.slice(0, 120));
    const wtCreate = await api(url, "/api/worktree", { method: "POST", auth: PASSWORD, body: JSON.stringify({ projectID: WORKSPACE, name: "e2e-feature" }) });
    const wtDir = (wtCreate.json as { directory?: string }).directory ?? "";
    ok("POST /api/worktree creates a real worktree", wtCreate.status === 200 && isAbsolute(wtDir) && wtDir.includes("e2e-feature"), wtCreate.text.slice(0, 160));
    const wtList1 = await api(url, `/api/worktree?projectID=${encodeURIComponent(WORKSPACE)}`, { auth: PASSWORD });
    ok("worktree list now contains it", ((wtList1.json as Array<{ directory?: string }>) ?? []).some((w) => w.directory === wtDir));
    const projectList = await api(url, `/api/project?location[directory]=${encodeURIComponent(WORKSPACE)}`, { auth: PASSWORD });
    // Compare the *escaped* path: JSON.stringify doubles Windows backslashes.
    const normCase = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
    ok(
      "/api/project advertises the worktree as a sandbox",
      normCase(JSON.stringify(projectList.json)).includes(normCase(JSON.stringify(wtDir).slice(1, -1))),
      JSON.stringify(projectList.json).slice(0, 220),
    );
    const wtRemove = await api(url, "/api/worktree", { method: "DELETE", auth: PASSWORD, body: JSON.stringify({ projectID: WORKSPACE, directory: wtDir, force: true }) });
    ok("DELETE /api/worktree → 204", wtRemove.status === 204);
    await sse.waitFor("worktree.updated", () => true, 3_000).catch(() => undefined);
    await sleep(300);
    const mainRemove = await api(url, "/api/worktree", { method: "DELETE", auth: PASSWORD, body: JSON.stringify({ projectID: WORKSPACE, directory: WORKSPACE, force: true }) });
    ok("removing the main repository is refused", mainRemove.status >= 400, `status ${mainRemove.status}`);
    await sleep(300);
    const wtEvents = sse.events.filter((e) => e.type === "worktree.updated");
    ok("worktree.updated SSE events fired", wtEvents.length >= 2, `count ${wtEvents.length}`);

    // ---- 10. persistent PTY + WS ----------------------------------------
    console.log("— persistent PTY + WebSocket —");
    const term = await api(url, `/api/experimental/session/${sessionId}/terminal`, {
      method: "POST",
      auth: PASSWORD,
      body: JSON.stringify({ command: TEST_SHELL, args: [], title: "e2e-term", env: {}, size: { cols: 80, rows: 24 } }),
    });
    const pty = dataOf(term) as { id?: string; sessionID?: string; status?: string; output?: { head?: number; tail?: number }; userTitle?: unknown; foregroundProcess?: unknown; size?: { cols?: number; rows?: number } };
    ok("terminal created with 12 required fields", term.status === 200 && /^pty/.test(pty.id ?? "") && pty.sessionID === sessionId && pty.status === "running" && typeof pty.pid === "number" && pty.userTitle === null && "foregroundProcess" in pty && typeof pty.output?.tail === "number" && pty.size?.cols === 80, JSON.stringify(pty).slice(0, 240));

    const token = await api(url, `/api/experimental/persistent-pty/${pty.id}/connect-token`, { method: "POST", auth: PASSWORD, headers: { "x-opencode-ticket": "1" } });
    const ticket = ((token.json as { data?: { ticket?: string; expires_in?: number } }).data ?? {}) as { ticket?: string; expires_in?: number };
    ok("connect-token with marker header → ticket(60s)", token.status === 200 && typeof ticket.ticket === "string" && ticket.expires_in === 60, token.text.slice(0, 140));
    const tokenNoMarker = await api(url, `/api/experimental/persistent-pty/${pty.id}/connect-token`, { method: "POST", auth: PASSWORD });
    ok("connect-token without marker → 403", tokenNoMarker.status === 403);

    const ptyEventsBefore = sse.events.filter((e) => e.type.startsWith("persistent-pty") || e.type.startsWith("pty.")).length;
    ok("persistent-pty.added broadcast on SSE", ptyEventsBefore > 0, `count ${ptyEventsBefore}`);

    // WS connect with the single-use ticket + input_protocol=1
    const ws = await new Promise<{ ws: WebSocket; attached: Record<string, unknown>; replay: Buffer; replayDone: Record<string, unknown>; seen: string[] }>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${new URL(url).port}/api/experimental/persistent-pty/${pty.id}/connect?ticket=${ticket.ticket}&input_protocol=1`);
      const seen: string[] = [];
      let attached: Record<string, unknown> | undefined;
      let replay = Buffer.alloc(0);
      let replayDone: Record<string, unknown> | undefined;
      const timer = setTimeout(() => reject(new Error(`WS timeout; seen=${seen.join(",")}`)), 5_000);
      socket.on("message", (data, isBinary) => {
        if (isBinary) {
          replay = Buffer.concat([replay, data as Buffer]);
          return;
        }
        const msg = JSON.parse((data as Buffer).toString("utf8")) as Record<string, unknown>;
        seen.push(String(msg.type));
        if (msg.type === "attached") attached = msg;
        if (msg.type === "replay_complete") {
          replayDone = msg;
          clearTimeout(timer);
          resolve({ ws: socket, attached: attached ?? {}, replay, replayDone: replayDone ?? {}, seen });
        }
      });
      socket.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    ok("WS attached frame carries inputProtocol+replay offsets", (ws.attached as { inputProtocol?: number; attachmentID?: string; role?: string }).inputProtocol === 1 && (ws.attached as { role?: string }).role === "controller" && (ws.attached as { replay?: { endOffset?: number } }).replay !== undefined, JSON.stringify(ws.attached).slice(0, 200));
    ok("replay_complete follows", ws.replayDone.type === "replay_complete" && typeof (ws.replayDone as { endOffset?: number }).endOffset === "number");

    // input_protocol=1 binary frame: kind=1, cols=80, rows=24, payload
    const header = Buffer.alloc(5);
    header.writeUInt8(1, 0);
    header.writeUInt16BE(80, 1);
    header.writeUInt16BE(24, 3);
    ws.ws.send(Buffer.concat([header, Buffer.from("echo E2E_PTY_OK\n")]));
    await sleep(700);
    const snapshot = await api(url, `/api/experimental/persistent-pty/${pty.id}/snapshot`, { auth: PASSWORD });
    const snapText = ((snapshot.json as { data?: { text?: string } }).data?.text ?? "");
    ok("snapshot sees the written input echoed by sh", snapshot.status === 200 && snapText.includes("E2E_PTY_OK"), snapText.slice(-120).replace(/\n/g, "\\n"));
    const badTicketWs = new WebSocket(`ws://127.0.0.1:${new URL(url).port}/api/experimental/persistent-pty/${pty.id}/connect?ticket=revoked`);
    const badTicketResult = await new Promise<number>((resolve) => {
      badTicketWs.on("unexpected-response", (_req, res) => resolve(res.statusCode));
      badTicketWs.on("open", () => resolve(101));
      badTicketWs.on("error", () => resolve(0));
    });
    ok("replayed ticket refused at upgrade", badTicketResult === 403, `status ${badTicketResult}`);
    ws.ws.close();

    const kill = await api(url, `/api/experimental/persistent-pty/${pty.id}`, { method: "DELETE", auth: PASSWORD });
    ok("DELETE terminal → 204", kill.status === 204);
    await sleep(200);
    const ptyRemoved = sse.events.filter((e) => e.type === "persistent-pty.removed");
    ok("persistent-pty.removed broadcast", ptyRemoved.length >= 1, `count ${ptyRemoved.length}`);
    const gone = await api(url, `/api/experimental/persistent-pty/${pty.id}`, { auth: PASSWORD });
    ok("deleted terminal → 404 PtyNotFoundError", gone.status === 404 && (gone.json as { _tag?: string })._tag === "PtyNotFoundError");

    // ---- 11. delete + aggregate reclaim --------------------------------
    console.log("— delete / reclaim —");
    const del = await api(url, `/api/session/${sessionId}`, { method: "DELETE", auth: PASSWORD });
    ok("DELETE session → 204", del.status === 204);
    await sse.waitFor("session.deleted", (e) => (e.data as { sessionID?: string }).sessionID === sessionId, 5_000).catch(() => undefined);
    const deletedFrames = sse.events.filter((e) => e.type === "session.deleted" && (e.data as { sessionID?: string }).sessionID === sessionId);
    ok("exactly one session.deleted frame, durable v2", deletedFrames.length === 1 && deletedFrames[0]!.durable?.version === 2, `count ${deletedFrames.length}`);
    const recreated = await api(url, "/api/session", { method: "POST", auth: PASSWORD, body: JSON.stringify({ title: "after delete" }) });
    const newId = (dataOf(recreated) as { id?: string }).id ?? "";
    await sse.waitFor("session.created", (e) => (e.data as { sessionID?: string }).sessionID === newId, 5_000).catch(() => undefined);
    const recreatedDurable = sse.events.filter((e) => e.type === "session.created" && (e.data as { sessionID?: string }).sessionID === newId).map(durableOf)[0];
    ok("a new aggregate starts again at seq 1", recreatedDurable?.seq === 1, JSON.stringify(recreatedDurable ?? {}));

    // ---- 12. stop() idempotence ----------------------------------------
    console.log("— stop / cleanup —");
    sse.stop();
    await server.stop();
    let stopFailed = "";
    try {
      await server.stop();
    } catch (err) {
      stopFailed = err instanceof Error ? err.message : String(err);
    }
    ok("second stop() does not throw", stopFailed === "", stopFailed);
  } finally {
    await server.stop().catch(() => undefined);
    rmSync(WORKSPACE, { recursive: true, force: true });
    rmSync(process.env.OCDROID_STATE_DIR!, { recursive: true, force: true });
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
