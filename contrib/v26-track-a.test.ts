/**
 * Track A unit/contract test: serializers + bootstrap + session routes.
 *
 * Runs real HTTP requests through createV2Context + createV2Router against a
 * mock V2Context, and validates every successful JSON response against the
 * OpenAPI 2.6.6 component schemas via the shared contract harness.
 *
 *   npx tsx contrib/v26-track-a.test.ts
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertDoesNotMatchSchema,
  assertMatchesSchema,
  assertMatchesV2Event,
} from "./v26-contract-harness.js";
import { SessionStore } from "../src/session-store.js";
import { parseDroidSessionFile, latestCompactionSummary } from "../src/droid-map.js";
import { createV2Context, createV2Router } from "../src/v2/router.js";
import {
  createBootstrapRoutes,
} from "../src/v2/routes-bootstrap.js";
import { createSessionRoutes } from "../src/v2/routes-session.js";
import {
  fromV2SessionId,
  toV2Agent,
  toV2Message,
  toV2Model,
  toV2Provider,
  toV2Session,
  toV2SessionId,
} from "../src/v2/serializers.js";
import {
  directoryOf,
  type BlobStoreLike,
  type CapabilitiesServiceLike,
  type FormBridgeLike,
  type ManagedSessionLike,
  type PtyManagerLike,
  type SessionManagerLike,
  type TicketStore,
  type V2Catalog,
  type V2Context,
  type V2Envelope,
  type V2FileAttachment,
  type V2ResolvedAttachment,
  type WorktreeManagerLike,
} from "../src/v2/types.js";
import type {
  OCAssistantMessage,
  OCUserMessage,
  OCMessageWithParts,
  OCModelRef,
  OCSession,
  OCSessionStatus,
  OCTodo,
} from "../src/types.js";

let checks = 0;
let failures = 0;

function ok(name: string, cond: boolean, detail = ""): void {
  checks++;
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failures++;
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function schema(name: string, data: unknown): boolean {
  try {
    assertMatchesSchema(name, data);
    return true;
  } catch (err) {
    ok(`schema ${name}`, false, err instanceof Error ? err.message.slice(0, 800) : String(err));
    return false;
  }
}

interface HttpResult {
  status: number;
  text: string;
  json: unknown;
  headers: Headers;
}

interface MockSession {
  info: OCSession;
  status: OCSessionStatus;
  model: OCModelRef | undefined;
  agentMode?: string;
  dormant: boolean;
  messages: OCMessageWithParts[];
  todos: OCTodo[];
}

interface MockState {
  sessions: Map<string, MockSession>;
  /** Durable alias map (stands in for SessionStore) used by the restart tests. */
  durableAliases?: Map<string, string>;
  /** Durable public-id map (stands in for SessionStore.publicId). */
  durablePublicIds?: Map<string, string>;
  createCalls: number;
  promptCalls: Array<{
    sessionId: string;
    text: string;
    model?: OCModelRef;
    noReply?: boolean;
    messageID?: string;
    variant?: string;
    attachments?: Array<{ mime: string; filename?: string; url: string }>;
    agent?: string;
  }>;
  compactCalls: Array<{ sessionId: string; model?: OCModelRef }>;
  forkCalls: Array<{ sessionId: string; messageID?: string }>;
  setModelCalls: Array<{ sessionId: string; ref: OCModelRef; variant?: string }>;
  setAgentCalls: Array<{ sessionId: string; agent: string }>;
  abortResult: boolean;
  events: Array<{ directory: string; event: V2Envelope }>;
  resolveCalls: Array<{ files: V2FileAttachment[]; directory: string }>;
  /** Messages Droid queued for a running turn, per session (the runtime steer queue). */
  steered: Map<string, Array<{ id: string; text: string }>>;
  /** Prompts parked by resume:false, per session. */
  pending: Map<string, Array<{ id: string; text: string }>>;
  /** resume flags the interrupt route passed to abort(). */
  abortCalls: Array<{ sessionId: string; resume?: boolean }>;
}

function makeManager(withSetAgent: boolean, withDurableAlias = false): { manager: SessionManagerLike; state: MockState } {
  const state: MockState = {
    sessions: new Map(),
    ...(withDurableAlias ? { durableAliases: new Map<string, string>(), durablePublicIds: new Map<string, string>() } : {}),
    createCalls: 0,
    promptCalls: [],
    compactCalls: [],
    forkCalls: [],
    setModelCalls: [],
    setAgentCalls: [],
    abortResult: true,
    events: [],
    resolveCalls: [],
    steered: new Map<string, Array<{ id: string; text: string }>>(),
    pending: new Map<string, Array<{ id: string; text: string }>>(),
    abortCalls: [],
  };

  const base = {
    async create(directory: string, title?: string, parentID?: string): Promise<OCSession> {
      state.createCalls++;
      const now = Date.now();
      const id = `ses_${randomUUID().replaceAll("-", "")}`;
      const info: OCSession = {
        id,
        projectID: directory,
        directory,
        title: title ?? "New session",
        version: "2.6.6",
        time: { created: now, updated: now },
        ...(parentID !== undefined ? { parentID } : {}),
      };
      const session: MockSession = {
        info,
        status: { type: "idle" },
        model: undefined,
        dormant: false,
        messages: [],
        todos: [],
      };
      state.sessions.set(id, session);
      return info;
    },
    list(directory?: string): OCSession[] {
      return [...state.sessions.values()]
        .map((s) => s.info)
        .filter((s) => directory === undefined || s.directory === directory);
    },
    listAll(): OCSession[] {
      return [...state.sessions.values()].map((s) => s.info);
    },
    get(id: string): ManagedSessionLike | undefined {
      return state.sessions.get(id);
    },
    async remove(id: string): Promise<boolean> {
      return state.sessions.delete(id);
    },
    async update(
      id: string,
      patch: { title?: string; archived?: number; metadata?: Record<string, unknown> },
    ): Promise<OCSession | undefined> {
      const s = state.sessions.get(id);
      if (s === undefined) return undefined;
      if (patch.title !== undefined) s.info.title = patch.title;
      if (patch.archived !== undefined) {
        if (patch.archived > 0) s.info.time.archived = patch.archived;
        else delete s.info.time.archived;
      }
      if (patch.metadata !== undefined) {
        if (Object.keys(patch.metadata).length > 0) s.info.metadata = patch.metadata;
        else delete s.info.metadata;
      }
      s.info.time.updated = Date.now();
      return s.info;
    },
    messages(id: string): OCMessageWithParts[] | undefined {
      return state.sessions.get(id)?.messages;
    },
    todos(id: string): OCTodo[] | undefined {
      return state.sessions.get(id)?.todos;
    },
    statuses(): Record<string, OCSessionStatus> {
      const out: Record<string, OCSessionStatus> = {};
      for (const [id, s] of state.sessions) out[id] = s.status;
      return out;
    },
    async abort(id: string, options?: { resume?: boolean }): Promise<boolean> {
      state.abortCalls.push({ sessionId: id, ...(options?.resume !== undefined ? { resume: options.resume } : {}) });
      const s = state.sessions.get(id);
      if (s !== undefined) s.status = { type: "idle" };
      if (options?.resume !== true) {
        state.steered.delete(id);
        state.pending.delete(id);
      }
      return state.abortResult;
    },
    async setModel(id: string, ref: OCModelRef, variant?: string): Promise<OCModelRef> {
      state.setModelCalls.push({ sessionId: id, ref, ...(variant !== undefined ? { variant } : {}) });
      const s = state.sessions.get(id);
      if (s === undefined) throw new Error(`unknown session: ${id}`);
      s.model = { ...ref };
      return s.model;
    },
    async prompt(
      sessionId: string,
      text: string,
      model?: OCModelRef,
      noReply?: boolean,
      messageID?: string,
      variant?: string,
      attachments?: Array<{ mime: string; filename?: string; url: string }>,
      agent?: string,
    ): Promise<void> {
      const s = state.sessions.get(sessionId);
      if (s === undefined) throw new Error(`unknown session: ${sessionId}`);
      state.promptCalls.push({
        sessionId,
        text,
        ...(model !== undefined ? { model } : {}),
        ...(noReply !== undefined ? { noReply } : {}),
        ...(messageID !== undefined ? { messageID } : {}),
        ...(variant !== undefined ? { variant } : {}),
        ...(attachments !== undefined ? { attachments } : {}),
        ...(agent !== undefined ? { agent } : {}),
      });
      if (messageID !== undefined && noReply === true) {
        const parked = state.pending.get(sessionId) ?? [];
        parked.push({ id: messageID, text });
        state.pending.set(sessionId, parked);
      } else if (messageID !== undefined) {
        const queue = state.steered.get(sessionId) ?? [];
        queue.push({ id: messageID, text });
        state.steered.set(sessionId, queue);
      }
    },
    async compact(sessionId: string, model?: OCModelRef): Promise<void> {
      if (!state.sessions.has(sessionId)) throw new Error(`unknown session: ${sessionId}`);
      state.compactCalls.push({ sessionId, ...(model !== undefined ? { model } : {}) });
    },
    async fork(sessionId: string, messageID?: string): Promise<OCSession> {
      state.forkCalls.push({ sessionId, ...(messageID !== undefined ? { messageID } : {}) });
      const parent = state.sessions.get(sessionId);
      if (parent === undefined) throw new Error(`unknown session: ${sessionId}`);
      const now = Date.now();
      const id = `ses_${randomUUID().replaceAll("-", "")}`;
      const info: OCSession = {
        id,
        projectID: parent.info.projectID,
        directory: parent.info.directory,
        title: `${parent.info.title} (fork)`,
        version: "2.6.6",
        time: { created: now, updated: now },
      };
      state.sessions.set(id, {
        info,
        status: { type: "idle" },
        model: parent.model,
        ...(parent.agentMode !== undefined ? { agentMode: parent.agentMode } : {}),
        dormant: false,
        messages: [],
        todos: [],
      });
      return info;
    },
    async waitForTurn(): Promise<void> {},
    steeredItems(id: string): Array<{ id: string; text: string }> {
      return [...(state.steered.get(id) ?? [])];
    },
    cancelSteer(id: string, messageID: string): boolean {
      const queue = state.steered.get(id);
      const at = queue?.findIndex((entry) => entry.id === messageID) ?? -1;
      if (queue === undefined || at < 0) return false;
      queue.splice(at, 1);
      return true;
    },
    pendingDeliveries(id: string): Array<{ id: string; text: string; delivery: "steer" | "queue" }> {
      return (state.pending.get(id) ?? []).map((entry) => ({ ...entry, delivery: "steer" as const }));
    },
    cancelPendingDelivery(id: string, messageID: string): boolean {
      const parked = state.pending.get(id);
      const at = parked?.findIndex((entry) => entry.id === messageID) ?? -1;
      if (parked === undefined || at < 0) return false;
      parked.splice(at, 1);
      return true;
    },
    pendingPermissions() {
      return [];
    },
    replyPermission() {
      return true;
    },
    pendingQuestions() {
      return [];
    },
    replyQuestion() {
      return true;
    },
    rejectQuestion() {
      return true;
    },
  };

  const withHooks = withSetAgent
    ? {
        setAgent(id: string, agent: string): void {
          state.setAgentCalls.push({ sessionId: id, agent });
          const s = state.sessions.get(id);
          if (s === undefined) throw new Error(`unknown session: ${id}`);
          s.agentMode = agent;
        },
        getSessionAgent(id: string): string | undefined {
          return state.sessions.get(id)?.agentMode;
        },
      }
    : {};

  const durableHooks = withDurableAlias
    ? {
        rememberAlias(id: string, alias: string): void {
          state.durableAliases?.set(alias, id);
          if (id !== "" && state.durablePublicIds !== undefined && !state.durablePublicIds.has(id)) {
            state.durablePublicIds.set(id, alias);
          }
        },
        resolveAlias(alias: string): string | undefined {
          return state.durableAliases?.get(alias);
        },
        getPublicId(id: string): string | undefined {
          return state.durablePublicIds?.get(id);
        },
      }
    : {};

  return { manager: { ...base, ...withHooks, ...durableHooks } as SessionManagerLike, state };
}

const catalog: V2Catalog = {
  providers: [
    {
      id: "droid",
      name: "Droid",
      models: {
        m1: {
          id: "m1",
          providerID: "droid",
          name: "Model One",
          capabilities: { input: { text: true, image: true }, output: { text: true } },
          variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } },
          cost: { input: 1, output: 2, cache: { read: 0.1, write: 0.2 } },
          limit: { context: 128000, output: 8192 },
        },
        m2: {
          id: "m2",
          providerID: "droid",
          name: "Model Two",
          capabilities: { input: { text: true }, output: { text: true } },
          variants: {},
          cost: { input: 0.5, output: 1, cache: { read: 0, write: 0 } },
          limit: { context: 64000, output: 4096 },
        },
      },
    },
  ],
  defaults: { droid: "m1" },
  default: { providerID: "droid", modelID: "m1" },
};

function makeBlobs(state: MockState): BlobStoreLike {
  return {
    async put(name: string, bytes: Buffer) {
      return {
        type: "file" as const,
        id: "blob_1",
        mime: "application/octet-stream",
        bytes: bytes.length,
        time: { created: Date.now(), updated: Date.now() },
        name,
      };
    },
    list() {
      return [];
    },
    get() {
      return undefined;
    },
    read() {
      return undefined;
    },
    delete() {
      return false;
    },
    async resolveAttachments(files: V2FileAttachment[], directory: string): Promise<V2ResolvedAttachment[]> {
      state.resolveCalls.push({ files, directory });
      return files.map((f, i) => ({
        mime: i === 0 ? "text/plain" : "application/octet-stream",
        filename: f.name ?? `file-${i}.bin`,
        url: f.uri.startsWith("data:") ? f.uri : `data:application/octet-stream;base64,AA==`,
      }));
    },
  };
}

function makeWorktrees(): WorktreeManagerLike {
  return {
    async list(_projectID: string) {
      return [{ directory: "/tmp/wt-sandbox", strategy: "git" }];
    },
    async create() {
      return { directory: "/tmp/wt-sandbox" };
    },
    async remove() {},
    async refresh() {},
  };
}

function makeNoopTickets(): TicketStore {
  return {
    issue() {
      return "tkt_noop";
    },
    consume() {
      return false;
    },
  };
}

interface Harness {
  ctx: V2Context;
  state: MockState;
  manager: SessionManagerLike;
  base: string;
  defaultDir: string;
  server: Server;
  close(): Promise<void>;
  request(method: string, path: string, body?: unknown): Promise<HttpResult>;
}

async function startHarness(
  opts: {
    withSetAgent?: boolean;
    withDurableAlias?: boolean;
    reuse?: { manager: SessionManagerLike; state: MockState };
    capabilities?: CapabilitiesServiceLike;
  } = {},
): Promise<Harness> {
  const defaultDir = process.cwd();
  const { manager, state } = opts.reuse ?? makeManager(opts.withSetAgent !== false, opts.withDurableAlias === true);
  const tickets = makeNoopTickets();
  const ctx = createV2Context({
    defaultDirectory: defaultDir,
    serverUrl: "http://127.0.0.1:4096",
    v2Version: "2.6.6",
    password: "",
    sessions: manager,
    getCatalog: async () => catalog,
    emitV2Event: (directory, event) => {
      state.events.push({ directory, event });
    },
    tickets,
    forms: {} as FormBridgeLike,
    blobs: makeBlobs(state),
    worktrees: makeWorktrees(),
    ptys: {} as PtyManagerLike,
    ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
  });
  ctx.subRouters.push(createBootstrapRoutes(ctx), createSessionRoutes(ctx));
  const router = createV2Router(ctx);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const directory = directoryOf(url, req, defaultDir);
    void router
      .handle(req, res, url, url.pathname, req.method ?? "GET", directory)
      .catch((err: unknown) => {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${addr.port}`;

  async function request(method: string, path: string, body?: unknown): Promise<HttpResult> {
    const hasBody = body !== undefined;
    const res = await fetch(base + path, {
      method,
      ...(hasBody
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
    const text = await res.text();
    let json: unknown;
    if (text !== "") {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { status: res.status, text, json, headers: res.headers };
  }

  return {
    ctx,
    state,
    manager,
    base,
    defaultDir,
    server,
    request,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function wrapperV1(body: unknown, extraKeys: string[] = []): Record<string, unknown> | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const keys = Object.keys(body).sort();
  const wanted = ["data", "location", ...extraKeys].sort();
  if (JSON.stringify(keys) !== JSON.stringify(wanted)) return undefined;
  return body as Record<string, unknown>;
}

function seedSession(
  state: MockState,
  opts: {
    id: string;
    directory: string;
    title: string;
    created: number;
    updated: number;
    parentID?: string;
    archived?: number;
    metadata?: Record<string, unknown>;
  },
): MockSession {
  const info: OCSession = {
    id: opts.id,
    projectID: opts.directory,
    directory: opts.directory,
    title: opts.title,
    version: "2.6.6",
    time: {
      created: opts.created,
      updated: opts.updated,
      ...(opts.archived !== undefined ? { archived: opts.archived } : {}),
    },
    ...(opts.parentID !== undefined ? { parentID: opts.parentID } : {}),
    ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
  };
  const session: MockSession = {
    info,
    status: { type: "idle" },
    model: { providerID: "droid", modelID: "m1" },
    agentMode: "build",
    dormant: false,
    messages: [],
    todos: [{ id: "todo_1", content: "Task one", status: "pending", priority: "high" }],
  };
  state.sessions.set(opts.id, session);
  return session;
}

function makeUserMessage(id: string, sessionID: string, text: string, created: number): OCMessageWithParts {
  const info: OCUserMessage = {
    id,
    sessionID,
    role: "user",
    time: { created },
    agent: "build",
    model: { providerID: "droid", modelID: "m1" },
  };
  return {
    info,
    parts: [{ id: `${id}_p`, sessionID, messageID: id, type: "text", text }],
  };
}

function makeAssistantMessage(
  id: string,
  sessionID: string,
  created: number,
  text: string,
  completed = created + 10,
): OCMessageWithParts {
  const info: OCAssistantMessage = {
    id,
    sessionID,
    role: "assistant",
    time: { created, ...(completed !== undefined ? { completed } : {}) },
    parentID: "msg_parent",
    modelID: "m1",
    providerID: "droid",
    mode: "build",
    path: { cwd: process.cwd(), root: process.cwd() },
    cost: 0.01,
    tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 1, write: 0 } },
    finish: "stop",
  };
  return {
    info,
    parts: [
      { id: `${id}_r`, sessionID, messageID: id, type: "reasoning", text: "thinking", time: { start: created, end: created + 2 } },
      { id: `${id}_t`, sessionID, messageID: id, type: "text", text },
    ],
  };
}

// ---------------------------------------------------------------------
// 1. Serializers
// ---------------------------------------------------------------------

function testSerializers(): void {
  console.log("\n— serializers —");

  const uuid = "11111111-2222-3333-4444-555555555555";
  const mapped = toV2SessionId(uuid);
  ok("legacy UUID maps to ^ses id", mapped.startsWith("ses"), mapped);
  ok("UUID mapping stable across calls", toV2SessionId(uuid) === mapped);
  ok("UUID mapping reversible", fromV2SessionId(mapped) === uuid);
  ok("already ^ses id preserved", toV2SessionId("ses_existing") === "ses_existing");
  const arbitrary = toV2SessionId("legacy-droid-session-42");
  ok("arbitrary legacy id maps stably", toV2SessionId("legacy-droid-session-42") === arbitrary);
  ok("arbitrary legacy id reversible", fromV2SessionId(arbitrary) === "legacy-droid-session-42");
  ok("arbitrary mapped id starts ses", arbitrary.startsWith("ses"));

  const ocSession: OCSession = {
    id: uuid,
    projectID: "/work/proj",
    directory: "/work/proj",
    title: "Session One",
    version: "2.6.6",
    time: { created: 100, updated: 200, archived: 50 },
  };
  const v2Session = toV2Session(ocSession, {
    model: { providerID: "droid", modelID: "m1" },
    agent: "build",
  });
  ok("toV2Session validates Session.Info", schema("Session.Info", v2Session));
  ok("toV2Session maps legacy id", v2Session.id === mapped, v2Session.id);
  ok("toV2Session preserves archived time", v2Session.time.archived === 50);
  const unarchived = toV2Session(ocSession, { archived: null });
  ok("toV2Session archived:null omits archived", unarchived.time.archived === undefined);

  const provider = toV2Provider({
    id: "droid",
    name: "Droid",
    source: "config",
    options: { legacy: true },
    models: { m1: {} },
    activation: "enabled",
  });
  ok("toV2Provider validates Provider.Info", schema("Provider.Info", provider));
  ok("toV2Provider package is present", provider.package === "@factory/droid", provider.package);
  ok("toV2Provider drops legacy source/options/models", !("source" in provider) && !("options" in provider) && !("models" in provider));
  try {
    assertDoesNotMatchSchema(
      "Provider.Info",
      { id: "x", name: "X", activation: "enabled" },
      "package is mandatory in 2.6.6",
    );
    ok("Provider.Info rejects missing package (negative contract)", true);
  } catch (err) {
    ok("Provider.Info rejects missing package (negative contract)", false, String(err));
  }

  const agent = toV2Agent({
    id: "build",
    name: "build",
    description: "Droid",
    mode: "primary",
    hidden: false,
    options: { legacy: true },
  });
  ok("toV2Agent validates Agent.Info", schema("Agent.Info", agent));
  ok("toV2Agent has request and permissions", agent.request !== undefined && Array.isArray(agent.permissions));
  ok("toV2Agent omits options", !("options" in agent));
  try {
    assertDoesNotMatchSchema(
      "Agent.Info",
      { id: "build", name: "build", mode: "primary", hidden: false, permissions: [], options: {} },
      "options is illegal and request is required",
    );
    ok("Agent.Info rejects options/missing request (negative contract)", true);
  } catch (err) {
    ok("Agent.Info rejects options/missing request (negative contract)", false, String(err));
  }

  const model = toV2Model(catalog.providers[0]!.models["m1"]!);
  ok("toV2Model validates Model.Info", schema("Model.Info", model));
  ok("toV2Model keeps variants/cost/limit", model.variants.length === 2 && model.cost.length === 1 && model.limit.context === 128000);

  const errorInfo: OCAssistantMessage = {
    id: "a2",
    sessionID: "ses_x",
    role: "assistant",
    time: { created: 30, completed: 40 },
    parentID: "u1",
    modelID: "m1",
    providerID: "droid",
    mode: "build",
    path: { cwd: "/work", root: "/work" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    error: { name: "ProviderError", data: { message: "bad stuff" } },
  };
  const assistantError = toV2Message({ info: errorInfo, parts: [] });
  ok("assistant error message validates Session.Message.Info", schema("Session.Message.Info", assistantError));
  ok(
    "assistant error is StructuredError {type,message}",
    schema("Session.StructuredError", (assistantError as unknown as { error?: unknown }).error),
  );

  const userInfo: OCUserMessage = {
    id: "u1",
    sessionID: "ses_x",
    role: "user",
    time: { created: 10 },
    agent: "build",
    model: { providerID: "droid", modelID: "m1" },
  };
  const userMessage: OCMessageWithParts = {
    info: userInfo,
    parts: [
      { id: "p1", sessionID: "ses_x", messageID: "u1", type: "text", text: "hello" },
      {
        id: "p2",
        sessionID: "ses_x",
        messageID: "u1",
        type: "file",
        mime: "image/png",
        filename: "a.png",
        url: "data:image/png;base64,aGk=",
      },
    ],
  };
  const v2User = toV2Message(userMessage);
  ok("user message validates Session.Message.Info", schema("Session.Message.Info", v2User));
  ok("user message id has msg_ prefix", v2User.id.startsWith("msg_"));

  const assistantInfo: OCAssistantMessage = {
    id: "a1",
    sessionID: "ses_x",
    role: "assistant",
    time: { created: 20, completed: 100 },
    parentID: "u1",
    modelID: "m1",
    providerID: "droid",
    mode: "build",
    path: { cwd: "/work", root: "/work" },
    cost: 0.02,
    tokens: { input: 3, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
    finish: "stop",
  };
  const toolParts: OCMessageWithParts["parts"] = [
    {
      id: "tp1",
      sessionID: "ses_x",
      messageID: "a1",
      type: "tool",
      callID: "call_1",
      tool: "bash",
      state: { status: "pending", input: {}, raw: "{\"cmd\":" },
    },
    {
      id: "tp2",
      sessionID: "ses_x",
      messageID: "a1",
      type: "tool",
      callID: "call_2",
      tool: "bash",
      state: { status: "running", input: { cmd: "ls" }, title: "listing", metadata: {}, time: { start: 30 } },
    },
    {
      id: "tp3",
      sessionID: "ses_x",
      messageID: "a1",
      type: "tool",
      callID: "call_3",
      tool: "read",
      state: {
        status: "completed",
        input: { path: "/tmp/x" },
        output: "",
        title: "read",
        metadata: {},
        time: { start: 40, end: 50 },
      },
    },
    {
      id: "tp4",
      sessionID: "ses_x",
      messageID: "a1",
      type: "tool",
      callID: "call_4",
      tool: "grep",
      state: {
        status: "error",
        input: { pattern: "x" },
        error: "boom",
        metadata: {},
        time: { start: 60, end: 70 },
      },
    },
  ];
  const assistantMessage: OCMessageWithParts = {
    info: assistantInfo,
    parts: [
      { id: "rp", sessionID: "ses_x", messageID: "a1", type: "reasoning", text: "think", time: { start: 21, end: 25 } },
      { id: "tx", sessionID: "ses_x", messageID: "a1", type: "text", text: "done" },
      ...toolParts,
    ],
  };
  const v2Assistant = toV2Message(assistantMessage);
  ok("assistant message validates Session.Message.Info", schema("Session.Message.Info", v2Assistant));
  ok("assistant message keeps tool content", v2Assistant.type === "assistant" && v2Assistant.content!.length === 6);
  if (v2Assistant.type === "assistant") {
    const tools = v2Assistant.content!.filter(
      (c): c is Record<string, unknown> => (c as Record<string, unknown>).type === "tool",
    );
    ok("tool blocks count", tools.length === 4);
    ok(
      "tool blocks drop callID/tool extras",
      tools.every((t) => !("callID" in t) && !("tool" in t)),
    );
    ok(
      "tool blocks all carry numeric time.created",
      tools.every((t) => typeof (t.time as Record<string, unknown> | undefined)?.created === "number"),
    );
    const completed = tools[2] as Record<string, unknown>;
    const completedState = completed.state as Record<string, unknown>;
    ok(
      "completed tool state always has non-empty content",
      Array.isArray(completedState.content) && completedState.content.length >= 1,
    );
  }
}

// ---------------------------------------------------------------------
// 2. Bootstrap HTTP routes
// ---------------------------------------------------------------------

async function testBootstrap(h: Harness): Promise<void> {
  console.log("\n— bootstrap routes —");

  const info = await h.request("GET", "/api/info");
  ok("GET /api/info 200", info.status === 200);
  ok("GET /api/info ServerInfo schema", schema("ServerInfo", info.json));
  const infoObj = info.json as Record<string, unknown>;
  ok("info version 2.6.6", infoObj.version === "2.6.6");
  ok("info hostname present", typeof infoObj.hostname === "string" || infoObj.hostname === null);
  ok(
    "info capabilities persistentPty",
    (infoObj.capabilities as Record<string, unknown> | undefined)?.persistentPty === true,
  );

  const location = await h.request("GET", "/api/location");
  ok("GET /api/location 200", location.status === 200);
  ok("location PublicInfo schema", schema("Location.PublicInfo", location.json));
  const locObj = location.json as { directory: string; project: { id: string } };

  const config = await h.request("GET", "/api/config");
  ok("GET /api/config returns []", config.status === 200 && Array.isArray(config.json) && (config.json as unknown[]).length === 0);

  const shells = await h.request("GET", "/api/config/shell");
  ok("GET /api/config/shell 200", shells.status === 200 && Array.isArray(shells.json));
  const shellList = shells.json as unknown[];
  ok("config/shell options validate", shellList.every((s) => schema("ConfigShell.Option", s)) && shellList.length > 0);
  ok("config/shell includes an acceptable shell", shellList.some((s) => (s as { acceptable?: boolean }).acceptable === true));

  const projects = await h.request("GET", "/api/project");
  ok("GET /api/project 200", projects.status === 200 && Array.isArray(projects.json));
  const projectList = projects.json as Array<Record<string, unknown>>;
  ok("projects validate Project schema", projectList.every((p) => schema("Project", p)));
  const matching = projectList.find((p) => p.id === locObj.project.id);
  ok("location project.id matches /api/project", matching !== undefined);
  ok(
    "project sandboxes aggregated from WorktreeManager",
    matching !== undefined && Array.isArray(matching.sandboxes) && (matching.sandboxes as string[]).includes("/tmp/wt-sandbox"),
  );
  const projectPath = `/api/project/${encodeURIComponent(locObj.project.id)}`;
  const patched = await h.request("PATCH", projectPath, {
    name: "Renamed Project",
    icon: { color: "#fff" },
    commands: { start: "echo hi" },
  });
  ok("PATCH /api/project 200", patched.status === 200);
  ok("patched Project schema", schema("Project", patched.json));
  ok("patched project fields", (patched.json as Record<string, unknown>).name === "Renamed Project");
  const afterPatch = await h.request("GET", "/api/project");
  const afterList = afterPatch.json as Array<Record<string, unknown>>;
  ok(
    "project patch persisted",
    afterList.some((p) => p.id === locObj.project.id && p.name === "Renamed Project"),
  );

  const providers = await h.request("GET", "/api/provider");
  ok("GET /api/provider 200 wrapper", providers.status === 200 && wrapperV1(providers.json) !== undefined);
  const providerData = (providers.json as { data: Array<Record<string, unknown>> }).data;
  ok("provider list schemas", providerData.length > 0 && providerData.every((p) => schema("Provider.Info", p)));
  ok("provider includes package", providerData[0]?.package === "@factory/droid");
  ok("provider has no legacy fields", !("source" in (providerData[0] ?? {})) && !("models" in (providerData[0] ?? {})));
  const oneProvider = await h.request("GET", "/api/provider/droid");
  ok("GET /api/provider/droid 200", oneProvider.status === 200 && schema("Provider.Info", (oneProvider.json as { data: unknown }).data));
  const missingProvider = await h.request("GET", "/api/provider/nope");
  ok("GET /api/provider/unknown 404", missingProvider.status === 404);

  const models = await h.request("GET", "/api/model");
  ok("GET /api/model 200 wrapper", models.status === 200 && wrapperV1(models.json) !== undefined);
  const modelData = (models.json as { data: unknown[] }).data;
  ok("model list schemas", modelData.length === 2 && modelData.every((m) => schema("Model.Info", m)));
  const modelChat = await h.request("GET", "/api/model?types=chat");
  ok("GET /api/model?types=chat returns chat models", (modelChat.json as { data: unknown[] }).data.length === 2);
  const modelImage = await h.request("GET", "/api/model?types=image");
  ok("GET /api/model?types=image returns empty", (modelImage.json as { data: unknown[] }).data.length === 0);
  const modelDefault = await h.request("GET", "/api/model/default");
  ok("GET /api/model/default 200", modelDefault.status === 200 && wrapperV1(modelDefault.json) !== undefined);
  ok(
    "GET /api/model/default schema",
    schema("Model.Info", (modelDefault.json as { data: unknown }).data),
  );

  const agents = await h.request("GET", "/api/agent");
  const agentData = (agents.json as { data: Array<Record<string, unknown>> }).data;
  ok("GET /api/agent 200 wrapper", agents.status === 200 && wrapperV1(agents.json) !== undefined);
  ok("agent list schemas", agentData.length >= 2 && agentData.every((a) => schema("Agent.Info", a)));
  ok("agent list has no options", agentData.every((a) => !("options" in a)));
  const buildAgent = await h.request("GET", "/api/agent/build");
  ok("GET /api/agent/build 200", buildAgent.status === 200 && schema("Agent.Info", (buildAgent.json as { data: unknown }).data));
  const missingAgent = await h.request("GET", "/api/agent/nope");
  ok("GET /api/agent/unknown 404", missingAgent.status === 404);

  const command = await h.request("GET", "/api/command");
  ok("GET /api/command wrapper", command.status === 200 && wrapperV1(command.json) !== undefined && (command.json as { data: unknown[] }).data.length === 0);
  const skill = await h.request("GET", "/api/skill");
  ok("GET /api/skill wrapper", skill.status === 200 && wrapperV1(skill.json) !== undefined && (skill.json as { data: unknown[] }).data.length === 0);
  const mcp = await h.request("GET", "/api/mcp");
  ok("GET /api/mcp wrapper", mcp.status === 200 && wrapperV1(mcp.json) !== undefined && Array.isArray((mcp.json as { data: unknown[] }).data));
  const mcpResource = await h.request("GET", "/api/mcp/resource");
  ok("GET /api/mcp/resource wrapper", mcpResource.status === 200 && wrapperV1(mcpResource.json) !== undefined);
  ok(
    "GET /api/mcp/resource Mcp.ResourceCatalog schema",
    schema("Mcp.ResourceCatalog", (mcpResource.json as { data: unknown }).data),
  );
  const plugin = await h.request("GET", "/api/plugin");
  ok("GET /api/plugin wrapper", plugin.status === 200 && wrapperV1(plugin.json) !== undefined && (plugin.json as { data: unknown[] }).data.length === 0);
  const reference = await h.request("GET", "/api/reference");
  ok("GET /api/reference wrapper", reference.status === 200 && wrapperV1(reference.json) !== undefined && Array.isArray((reference.json as { data: unknown[] }).data));
  const integration = await h.request("GET", "/api/integration");
  ok("GET /api/integration wrapper", integration.status === 200 && wrapperV1(integration.json) !== undefined && Array.isArray((integration.json as { data: unknown[] }).data));
  const integrationOne = await h.request("GET", "/api/integration/nope");
  ok("GET /api/integration/unknown 404", integrationOne.status === 404);

  const creds = await h.request("GET", "/api/credential");
  ok(
    "GET /api/credential returns data:[] without location",
    creds.status === 200 &&
      JSON.stringify(Object.keys(creds.json as object).sort()) === JSON.stringify(["data"]) &&
      Array.isArray((creds.json as { data: unknown[] }).data) &&
      (creds.json as { data: unknown[] }).data.length === 0,
  );
  const createdCred = await h.request("POST", "/api/credential", {
    integrationID: "int_1",
    label: "Main key",
    value: { type: "key", key: "secret" },
  });
  ok("POST /api/credential 200", createdCred.status === 200);
  ok("credential entry schema", schema("Credential.Entry", (createdCred.json as { data: unknown }).data));
  const credID = String((createdCred.json as { data: { id: string } }).data.id);
  const patchCred = await h.request("PATCH", `/api/credential/${encodeURIComponent(credID)}`, { label: "Renamed" });
  ok("PATCH /api/credential 204", patchCred.status === 204);
  const activateCred = await h.request("POST", `/api/credential/${encodeURIComponent(credID)}/activate`);
  ok("POST /api/credential activate 204", activateCred.status === 204);
  const deleteCred = await h.request("DELETE", `/api/credential/${encodeURIComponent(credID)}`);
  ok("DELETE /api/credential 204", deleteCred.status === 204);

  const flag = await h.request("GET", "/api/experimental/flag");
  ok(
    "GET /api/experimental/flag shape",
    flag.status === 200 &&
      wrapperV1(flag.json) !== undefined &&
      JSON.stringify((flag.json as { data: unknown }).data) === "{}",
  );
  const migration = await h.request("GET", "/api/experimental/migration/v1");
  ok("GET /api/experimental/migration/v1 completed", migration.status === 200 && (migration.json as { status?: string }).status === "completed");
}

// ---------------------------------------------------------------------
// 3. Session / message HTTP routes
// ---------------------------------------------------------------------

async function testSessions(h: Harness): Promise<void> {
  console.log("\n— session routes —");
  const dir = h.defaultDir;
  const legacyUUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const legacyV2 = toV2SessionId(legacyUUID);

  const a = seedSession(h.state, { id: "ses_root_a", directory: dir, title: "Alpha Project", created: 500, updated: 1000 });
  const b = seedSession(h.state, {
    id: "ses_root_b",
    directory: dir,
    title: "beta",
    created: 600,
    updated: 2000,
    archived: 3000,
  });
  seedSession(h.state, {
    id: legacyUUID,
    directory: "/work/sub",
    title: "Gamma child",
    created: 700,
    updated: 1500,
    parentID: "ses_root_a",
  });
  seedSession(h.state, { id: "ses_root_d", directory: "/work/other", title: "Delta", created: 400, updated: 500 });

  a.messages = [
    makeUserMessage("msg_m1", "ses_root_a", "first user", 100),
    makeAssistantMessage("msg_m2", "ses_root_a", 200, "first reply"),
    makeUserMessage("msg_m3", "ses_root_a", "second user", 300),
  ];
  a.status = { type: "busy" };
  b.status = { type: "idle" };

  // --- list ordering + cursor pagination ---
  const checkSessions = (r: HttpResult, label: string): Array<Record<string, unknown>> => {
    ok(`${label} 200`, r.status === 200);
    const body = r.json as Record<string, unknown> | undefined;
    const validWrapper =
      body !== undefined &&
      JSON.stringify(Object.keys(body).sort()) === JSON.stringify(["cursor", "data"]) &&
      Array.isArray(body.data) &&
      typeof body.cursor === "object" &&
      body.cursor !== null &&
      JSON.stringify(Object.keys(body.cursor as object).sort()) === JSON.stringify(["next", "previous"]);
    ok(`${label} wrapper shape`, validWrapper);
    const data = (body?.data ?? []) as Array<Record<string, unknown>>;
    ok(`${label} Session.Info schemas`, data.every((s) => schema("Session.Info", s)));
    ok(`${label} ids are ^ses`, data.every((s) => typeof s.id === "string" && s.id.startsWith("ses")));
    return data;
  };

  const page1 = await h.request("GET", "/api/session?limit=2&order=desc");
  const page1Data = checkSessions(page1, "GET /api/session page1");
  ok("desc page1 order", page1Data[0]?.id === "ses_root_b" && page1Data[1]?.id === legacyV2, JSON.stringify(page1Data.map((s) => s.id)));
  const cursor1 = (page1.json as { cursor: { next: string | null; previous: string | null } }).cursor;
  ok("page1 previous null, next present", cursor1.previous === null && typeof cursor1.next === "string");

  const page2 = await h.request("GET", `/api/session?cursor=${encodeURIComponent(cursor1.next!)}`);
  const page2Data = checkSessions(page2, "GET /api/session page2");
  ok("page2 order", page2Data[0]?.id === "ses_root_a" && page2Data[1]?.id === "ses_root_d", JSON.stringify(page2Data.map((s) => s.id)));
  const cursor2 = (page2.json as { cursor: { next: string | null; previous: string | null } }).cursor;
  ok("page2 next null previous present", cursor2.next === null && typeof cursor2.previous === "string");
  const back = await h.request("GET", `/api/session?cursor=${encodeURIComponent(cursor2.previous!)}`);
  const backData = checkSessions(back, "GET /api/session back");
  ok("previous cursor returns page1", backData[0]?.id === page1Data[0]?.id && backData[1]?.id === page1Data[1]?.id);

  const asc = await h.request("GET", "/api/session?order=asc&limit=4");
  const ascData = checkSessions(asc, "GET /api/session order asc");
  ok("asc order oldest first", ascData[0]?.id === "ses_root_d" && ascData[3]?.id === "ses_root_b");

  const roots = await h.request("GET", "/api/session?parentID=null");
  const rootsData = checkSessions(roots, "GET /api/session parentID=null");
  ok(
    "parentID=null returns roots only",
    rootsData.length === 3 && rootsData.every((s) => s.id !== legacyV2) && rootsData.every((s) => !("parentID" in s)),
  );

  const children = await h.request("GET", "/api/session?parentID=ses_root_a");
  const childrenData = checkSessions(children, "GET /api/session parentID=ses_root_a");
  ok("parentID filter returns child", childrenData.length === 1 && childrenData[0]?.id === legacyV2);

  const archivedTrue = await h.request("GET", "/api/session?archived=true");
  const archivedTrueData = checkSessions(archivedTrue, "GET /api/session archived=true");
  ok("archived=true only archived", archivedTrueData.length === 1 && archivedTrueData[0]?.id === "ses_root_b");
  const archivedFalse = await h.request("GET", "/api/session?archived=false");
  const archivedFalseData = checkSessions(archivedFalse, "GET /api/session archived=false");
  ok("archived=false excludes archived", archivedFalseData.length === 3 && archivedFalseData.every((s) => s.id !== "ses_root_b"));

  const searched = await h.request("GET", "/api/session?search=alpha");
  const searchedData = checkSessions(searched, "GET /api/session search");
  ok("search is case-insensitive", searchedData.length === 1 && searchedData[0]?.id === "ses_root_a");
  const byDir = await h.request("GET", `/api/session?directory=${encodeURIComponent(dir)}`);
  const byDirData = checkSessions(byDir, "GET /api/session directory filter");
  ok("directory filter exact", byDirData.length === 2 && byDirData.every((s) => ["ses_root_a", "ses_root_b"].includes(String(s.id))));
  const byProject = await h.request("GET", `/api/session?project=${encodeURIComponent(dir)}&subpath=sub`);
  // subpath "sub" relative to project dir won't match /work/sub (outside dir); expect empty.
  const byProjectData = checkSessions(byProject, "GET /api/session project+subpath");
  ok("project+subpath filter yields empty", byProjectData.length === 0);

  const badLimit = await h.request("GET", "/api/session?limit=0");
  ok("invalid limit 400", badLimit.status === 400);
  const badOrder = await h.request("GET", "/api/session?order=random");
  ok("invalid order 400", badOrder.status === 400);
  const badCursor = await h.request("GET", "/api/session?cursor=not-a-cursor");
  ok("invalid cursor 400", badCursor.status === 400 && typeof (badCursor.json as Record<string, unknown>)?._tag === "string");

  // --- active ---
  const active = await h.request("GET", "/api/session/active");
  ok("GET /api/session/active 200", active.status === 200);
  const activeBody = active.json as { data: Record<string, unknown> };
  ok(
    "active wrapper shape",
    JSON.stringify(Object.keys(active.json as object).sort()) === JSON.stringify(["data"]) &&
      Object.keys(activeBody.data).every((key) => key.startsWith("ses")),
  );
  ok("active includes busy session", JSON.stringify(activeBody.data["ses_root_a"]) === JSON.stringify({ type: "running" }));
  ok("active schema entries", Object.values(activeBody.data).every((v) => schema("SessionActive", v)));

  // --- get / legacy id mapping ---
  const getA = await h.request("GET", "/api/session/ses_root_a");
  ok("GET /api/session/:id 200", getA.status === 200 && schema("Session.Info", (getA.json as { data: unknown }).data));
  const getLegacy = await h.request("GET", `/api/session/${legacyV2}`);
  ok("GET legacy mapped session 200", getLegacy.status === 200);
  const legacyData = (getLegacy.json as { data: Record<string, unknown> }).data;
  ok("legacy session exposes ^ses id", legacyData.id === legacyV2 && schema("Session.Info", legacyData));
  const missingSession = await h.request("GET", "/api/session/ses_missing");
  ok("GET unknown session 404", missingSession.status === 404);

  // --- create idempotent + initial fields ---
  const createCallsBefore = h.state.createCalls;
  const createBody = {
    id: "ses_client_requested",
    title: "Created session",
    location: { directory: dir },
    agent: "plan",
    metadata: { origin: "test" },
    permissions: [],
  };
  const created1 = await h.request("POST", "/api/session", createBody);
  ok("POST /api/session 200", created1.status === 200);
  const createdData = (created1.json as { data: Record<string, unknown> }).data;
  ok("POST /api/session schema", schema("Session.Info", createdData));
  ok("POST /api/session honors requested id", createdData.id === "ses_client_requested");
  ok("POST /api/session initial agent", createdData.agent === "plan");
  ok("POST /api/session initial metadata", (createdData.metadata as Record<string, unknown> | undefined)?.origin === "test");
  ok("POST /api/session called create once", h.state.createCalls === createCallsBefore + 1);
  const created2 = await h.request("POST", "/api/session", createBody);
  ok("POST /api/session idempotent replay", created2.status === 200 && (created2.json as { data: Record<string, unknown> }).data.id === "ses_client_requested");
  ok("idempotent replay did not create again", h.state.createCalls === createCallsBefore + 1);
  const getCreated = await h.request("GET", "/api/session/ses_client_requested");
  ok("GET requested id resolves", getCreated.status === 200 && (getCreated.json as { data: { id: string } }).data.id === "ses_client_requested");

  // --- patch session ---
  const patch1 = await h.request("PATCH", "/api/session/ses_root_a", {
    title: "Renamed Alpha",
    metadata: { x: 1 },
    archived: true,
  });
  ok("PATCH /api/session/:id 204", patch1.status === 204 && patch1.text === "");
  const afterPatchA = await h.request("GET", "/api/session/ses_root_a");
  const patchedA = (afterPatchA.json as { data: Record<string, unknown> }).data;
  ok("PATCH renamed session", patchedA.title === "Renamed Alpha" && schema("Session.Info", patchedA));
  ok("PATCH metadata updated", JSON.stringify(patchedA.metadata) === JSON.stringify({ x: 1 }));
  ok("PATCH archived true sets time.archived", typeof (patchedA.time as Record<string, unknown>).archived === "number");
  const patch2 = await h.request("PATCH", "/api/session/ses_root_a", { archived: false, metadata: { y: 2 } });
  ok("PATCH unarchive 204", patch2.status === 204);
  const afterPatch2 = await h.request("GET", "/api/session/ses_root_a");
  const patchedA2 = (afterPatch2.json as { data: Record<string, unknown> }).data;
  ok("PATCH archived false removes time.archived", (patchedA2.time as Record<string, unknown>).archived === undefined);
  ok("PATCH metadata merges", JSON.stringify(patchedA2.metadata) === JSON.stringify({ x: 1, y: 2 }));
  const patch3 = await h.request("PATCH", "/api/session/ses_root_a", { metadata: null });
  ok("PATCH metadata null 204", patch3.status === 204);
  ok(
    "PATCH metadata null clears",
    ((await h.request("GET", "/api/session/ses_root_a")).json as { data: { metadata?: unknown } }).data.metadata === undefined,
  );

  // --- prompt with files + inbox ---
  const prompt = await h.request("POST", "/api/session/ses_root_a/prompt", {
    id: "msg_user_1",
    text: "hello agent",
    files: [{ uri: "data:text/plain;base64,aGk=", name: "hi.txt" }],
    agents: [{ name: "explore" }],
    skills: [{ id: "skill_1" }],
    metadata: { source: "test" },
    delivery: "queue",
  });
  ok("POST prompt 200", prompt.status === 200);
  const promptData = (prompt.json as { data: Record<string, unknown> }).data;
  ok("prompt Session.Inbox.User schema", schema("Session.Inbox.User", promptData));
  ok("prompt response has no top-level text", !("text" in promptData));
  ok("prompt payload text", (promptData.payload as Record<string, unknown>).text === "hello agent");
  ok("prompt payload files", Array.isArray((promptData.payload as Record<string, unknown>).files));
  ok("prompt delivery echoed", promptData.delivery === "queue");
  ok("blobs.resolveAttachments called with files", h.state.resolveCalls.length === 1);
  ok(
    "resolveAttachments got file + session directory",
    h.state.resolveCalls[0]?.files.length === 1 &&
      (h.state.resolveCalls[0]?.files[0] as unknown as { uri?: string })?.uri === "data:text/plain;base64,aGk=" &&
      h.state.resolveCalls[0]?.directory === dir,
  );
  const lastPrompt = h.state.promptCalls.at(-1);
  ok(
    "prompt forwarded attachments/messageID",
    lastPrompt?.sessionId === "ses_root_a" &&
      lastPrompt?.text === "hello agent" &&
      lastPrompt?.messageID === "msg_user_1" &&
      lastPrompt?.attachments?.[0]?.mime === "text/plain" &&
      lastPrompt?.attachments?.[0]?.url === "data:text/plain;base64,aGk=",
  );

  const inbox1 = await h.request("GET", "/api/session/ses_root_a/inbox");
  const inbox1Data = (inbox1.json as { data: unknown[] }).data;
  ok("GET inbox 200 shape", inbox1.status === 200 && Object.keys(inbox1.json as object).join(",") === "data" && Array.isArray(inbox1Data));
  ok("inbox items validate Session.Inbox.Info", inbox1Data.every((i) => schema("Session.Inbox.Info", i)));
  ok("inbox contains prompt item", inbox1Data.some((i) => (i as { id?: string }).id === "msg_user_1"));
  const patchInbox = await h.request("PATCH", "/api/session/ses_root_a/inbox/msg_user_1", { delivery: "steer" });
  ok("PATCH inbox 204", patchInbox.status === 204);
  const inbox2 = await h.request("GET", "/api/session/ses_root_a/inbox");
  const inboxItem2 = (inbox2.json as { data: Array<Record<string, unknown>> }).data.find((i) => i.id === "msg_user_1");
  ok("inbox delivery changed", inboxItem2?.delivery === "steer");
  const delInbox = await h.request("DELETE", "/api/session/ses_root_a/inbox/msg_user_1");
  ok("DELETE inbox 204", delInbox.status === 204);
  const inbox3 = await h.request("GET", "/api/session/ses_root_a/inbox");
  ok("inbox item cancelled", !(inbox3.json as { data: Array<{ id?: string }> }).data.some((i) => i.id === "msg_user_1"));

  // --- inbox delivered lifecycle: queued → picked up by Droid → gone ---
  const prompt2 = await h.request("POST", "/api/session/ses_root_a/prompt", { id: "msg_user_2", text: "steer me" });
  ok("second prompt 200", prompt2.status === 200);
  const queuedInbox = (await h.request("GET", "/api/session/ses_root_a/inbox")).json as { data: Array<{ id?: string }> };
  ok("queued message is pending in inbox", queuedInbox.data.some((i) => i.id === "msg_user_2"));
  const deliveredCount = (): number =>
    h.state.events.filter(
      (e) => e.event.type === "session.inbox.delivered" && (e.event.data as { inboxID?: string }).inboxID === "msg_user_2",
    ).length;
  ok("no delivered event while queued", deliveredCount() === 0);
  // Droid took the message into the turn: the runtime queue lets it go.
  const runtimeQueue = h.state.steered.get("ses_root_a") ?? [];
  const queuedAt = runtimeQueue.findIndex((e) => e.id === "msg_user_2");
  if (queuedAt >= 0) runtimeQueue.splice(queuedAt, 1);
  const deliveredInbox = (await h.request("GET", "/api/session/ses_root_a/inbox")).json as { data: Array<{ id?: string }> };
  ok("delivered message leaves the inbox", !deliveredInbox.data.some((i) => i.id === "msg_user_2"));
  ok("session.inbox.delivered emitted once", deliveredCount() === 1);
  await h.request("GET", "/api/session/ses_root_a/inbox");
  ok("delivered event is not repeated", deliveredCount() === 1);

  // --- resume:false parks the prompt until the next run ---
  const parkedPrompt = await h.request("POST", "/api/session/ses_root_a/prompt", { id: "msg_parked_1", text: "parked", resume: false });
  ok("resume:false prompt 200", parkedPrompt.status === 200);
  const parkedInbox = (await h.request("GET", "/api/session/ses_root_a/inbox")).json as { data: Array<{ id?: string }> };
  ok("resume:false prompt is pending in inbox", parkedInbox.data.some((i) => i.id === "msg_parked_1"));
  const deliveredParked = (): number =>
    h.state.events.filter(
      (e) => e.event.type === "session.inbox.delivered" && (e.event.data as { inboxID?: string }).inboxID === "msg_parked_1",
    ).length;
  ok("resume:false emits no delivered event", deliveredParked() === 0);
  // The next run hands it to Droid: the runtime queue now owns it.
  const parkedList = h.state.pending.get("ses_root_a") ?? [];
  const parkedAt = parkedList.findIndex((e) => e.id === "msg_parked_1");
  if (parkedAt >= 0) parkedList.splice(parkedAt, 1);
  const runtimeQueue2 = h.state.steered.get("ses_root_a") ?? [];
  runtimeQueue2.push({ id: "msg_parked_1", text: "parked" });
  h.state.steered.set("ses_root_a", runtimeQueue2);
  const handedInbox = (await h.request("GET", "/api/session/ses_root_a/inbox")).json as { data: Array<{ id?: string }> };
  ok("handed to Droid stays pending until picked up", handedInbox.data.some((i) => i.id === "msg_parked_1") && deliveredParked() === 0);
  const pickupAt = runtimeQueue2.findIndex((e) => e.id === "msg_parked_1");
  if (pickupAt >= 0) runtimeQueue2.splice(pickupAt, 1);
  const afterPickup = (await h.request("GET", "/api/session/ses_root_a/inbox")).json as { data: Array<{ id?: string }> };
  ok("parked prompt delivers exactly once", !afterPickup.data.some((i) => i.id === "msg_parked_1") && deliveredParked() === 1);

  // Cancelling a parked prompt removes it from the pending list.
  await h.request("POST", "/api/session/ses_root_a/prompt", { id: "msg_parked_2", text: "cancel me", resume: false });
  const cancelParked = await h.request("DELETE", "/api/session/ses_root_a/inbox/msg_parked_2");
  ok("DELETE parked inbox 204", cancelParked.status === 204);
  ok("parked prompt cancelled from the runtime list", (h.state.pending.get("ses_root_a") ?? []).every((e) => e.id !== "msg_parked_2"));

  // Invalid resume values are rejected.
  const badResume = await h.request("POST", "/api/session/ses_root_a/prompt", { text: "x", resume: "maybe" });
  ok("invalid prompt resume 400", badResume.status === 400);
  const badInterruptResume = await h.request("POST", "/api/session/ses_root_a/interrupt?resume=maybe");
  ok("invalid interrupt resume 400", badInterruptResume.status === 400);

  // Interrupt: resume=true keeps pending steer input, the default cancels it.
  await h.request("POST", "/api/session/ses_root_a/prompt", { id: "msg_steer_keep", text: "keep me" });
  const resumeInterrupt = await h.request("POST", "/api/session/ses_root_a/interrupt?resume=true");
  ok("interrupt?resume=true 200", resumeInterrupt.status === 200 && (resumeInterrupt.json as { interrupted?: boolean }).interrupted === true);
  ok("resume=true forwarded to abort", h.state.abortCalls.at(-1)?.resume === true);
  ok(
    "resume=true emits no cancelled event",
    h.state.events.every((e) => !(e.event.type === "session.inbox.cancelled" && (e.event.data as { inboxID?: string }).inboxID === "msg_steer_keep")),
  );
  await h.request("POST", "/api/session/ses_root_a/prompt", { id: "msg_steer_drop", text: "drop me" });
  const plainInterrupt = await h.request("POST", "/api/session/ses_root_a/interrupt");
  ok("interrupt default 200", plainInterrupt.status === 200);
  ok("default interrupt forwards resume=false", h.state.abortCalls.at(-1)?.resume === false);
  ok(
    "default interrupt cancels pending steer",
    h.state.events.some((e) => e.event.type === "session.inbox.cancelled" && (e.event.data as { inboxID?: string }).inboxID === "msg_steer_drop"),
  );

  // prompt invalid
  const badPrompt = await h.request("POST", "/api/session/ses_root_a/prompt", { text: 1 });
  ok("prompt missing text 400", badPrompt.status === 400);
  const badDelivery = await h.request("POST", "/api/session/ses_root_a/prompt", { text: "x", delivery: "later" });
  ok("prompt invalid delivery 400", badDelivery.status === 400);

  // --- messages list / detail ---
  const checkMessages = (r: HttpResult, label: string): Array<Record<string, unknown>> => {
    ok(`${label} 200`, r.status === 200);
    const body = r.json as Record<string, unknown> | undefined;
    const validWrapper =
      body !== undefined &&
      JSON.stringify(Object.keys(body).sort()) === JSON.stringify(["cursor", "data"]) &&
      Array.isArray(body.data) &&
      typeof body.cursor === "object" &&
      body.cursor !== null &&
      JSON.stringify(Object.keys(body.cursor as object).sort()) === JSON.stringify(["next", "previous"]);
    ok(`${label} wrapper shape`, validWrapper);
    const data = (body?.data ?? []) as Array<Record<string, unknown>>;
    ok(`${label} Session.Message.Info schemas`, data.every((m) => schema("Session.Message.Info", m)));
    return data;
  };

  const msgPage1 = await h.request("GET", "/api/session/ses_root_a/message?limit=2&order=asc");
  const msgPage1Data = checkMessages(msgPage1, "GET messages page1");
  ok("message page1 order", msgPage1Data[0]?.id === "msg_m1" && msgPage1Data[1]?.id === "msg_m2");
  const msgCursor1 = (msgPage1.json as { cursor: { next: string | null; previous: string | null } }).cursor;
  ok("message page1 cursor next", msgCursor1.previous === null && typeof msgCursor1.next === "string");
  const msgPage2 = await h.request("GET", `/api/session/ses_root_a/message?cursor=${encodeURIComponent(msgCursor1.next!)}`);
  const msgPage2Data = checkMessages(msgPage2, "GET messages page2");
  ok("message page2 has last item", msgPage2Data.length === 1 && msgPage2Data[0]?.id === "msg_m3");
  ok(
    "message page2 next null previous set",
    (msgPage2.json as { cursor: { next: unknown; previous: unknown } }).cursor.next === null &&
      typeof (msgPage2.json as { cursor: { previous: unknown } }).cursor.previous === "string",
  );
  const assistantOnly = await h.request("GET", "/api/session/ses_root_a/message?type=assistant");
  const assistantOnlyData = checkMessages(assistantOnly, "GET messages type=assistant");
  ok("message type filter assistant", assistantOnlyData.length === 1 && assistantOnlyData[0]?.type === "assistant");
  const badMsgType = await h.request("GET", "/api/session/ses_root_a/message?type=bogus");
  ok("invalid message type 400", badMsgType.status === 400);
  const msgDetail = await h.request("GET", "/api/session/ses_root_a/message/msg_m2");
  ok("GET message detail 200", msgDetail.status === 200 && schema("Session.Message.Info", (msgDetail.json as { data: unknown }).data));
  const missingMsg = await h.request("GET", "/api/session/ses_root_a/message/msg_nope");
  ok("GET unknown message 404", missingMsg.status === 404);

  // --- fork ---
  const fork = await h.request("POST", "/api/session/ses_root_a/fork", { before: "msg_m2" });
  ok("POST fork 200", fork.status === 200);
  const forkData = (fork.json as { data: Record<string, unknown> }).data;
  ok("fork Session.Info schema", schema("Session.Info", forkData));
  ok(
    "fork boundary in Session.Info",
    (forkData.fork as Record<string, unknown> | undefined)?.sessionID === "ses_root_a" &&
      ((forkData.fork as Record<string, unknown>).boundary as Record<string, unknown>).messageID === "msg_m2",
  );
  ok("sessions.fork called with before", h.state.forkCalls.at(-1)?.sessionId === "ses_root_a" && h.state.forkCalls.at(-1)?.messageID === "msg_m2");

  // --- compact ---
  const compact = await h.request("POST", "/api/session/ses_root_a/compact", { id: "msg_compact_1", delivery: "steer" });
  ok("POST compact 200 (not 204)", compact.status === 200);
  const compactData = (compact.json as { data: unknown }).data;
  ok("compact Session.Inbox.Compaction schema", schema("Session.Inbox.Compaction", compactData));
  ok("compact payload non-null", (compactData as { payload: unknown }).payload !== null && (compactData as { payload: unknown }).payload !== undefined);
  ok("compact forwarded", h.state.compactCalls.length >= 1);

  // --- interrupt ---
  h.state.abortResult = true;
  const interrupt = await h.request("POST", "/api/session/ses_root_a/interrupt");
  ok("POST interrupt 200", interrupt.status === 200);
  ok("interrupt schema exact {interrupted}", schema("SessionInterruptResponse", interrupt.json) && JSON.stringify(interrupt.json) === JSON.stringify({ interrupted: true }));
  h.state.abortResult = false;
  const interruptFalse = await h.request("POST", "/api/session/ses_root_b/interrupt");
  ok("interrupt false response", schema("SessionInterruptResponse", interruptFalse.json) && (interruptFalse.json as { interrupted: boolean }).interrupted === false);

  // --- agent ---
  const agentSwitch = await h.request("POST", "/api/session/ses_root_a/agent", { agent: "plan" });
  ok("POST agent 204", agentSwitch.status === 204 && agentSwitch.text === "");
  ok("setAgent hook called", h.state.setAgentCalls.at(-1)?.agent === "plan");
  const afterAgent = await h.request("GET", "/api/session/ses_root_a");
  ok("session agent updated", (afterAgent.json as { data: { agent?: string } }).data.agent === "plan");
  const badAgent = await h.request("POST", "/api/session/ses_root_a/agent", {});
  ok("POST agent missing agent 400", badAgent.status === 400);

  // --- model ---
  const modelSwitch = await h.request("POST", "/api/session/ses_root_a/model", {
    model: { id: "m1", providerID: "droid", variant: "high" },
  });
  ok("POST model 204", modelSwitch.status === 204);
  ok("setModel hook called with variant", h.state.setModelCalls.at(-1)?.variant === "high");
  const afterModel = await h.request("GET", "/api/session/ses_root_a");
  const modelOut = (afterModel.json as { data: { model?: Record<string, unknown> } }).data.model;
  ok("session model updated with variant", modelOut?.id === "m1" && modelOut?.providerID === "droid" && modelOut?.variant === "high");
  ok("session.model validates Model.Ref", schema("Model.Ref", modelOut));
  const badModel = await h.request("POST", "/api/session/ses_root_a/model", { model: {} });
  ok("POST model invalid 400", badModel.status === 400);

  // --- view ---
  const view = await h.request("POST", "/api/session/ses_root_a/view", { idle: 42 });
  ok("POST view 204", view.status === 204);
  const afterView = await h.request("GET", "/api/session/ses_root_a");
  ok(
    "session time.viewed recorded",
    typeof (afterView.json as { data: { time: { viewed?: number } } }).data.time.viewed === "number",
  );
  const badView = await h.request("POST", "/api/session/ses_root_a/view", { idle: "soon" });
  ok("POST view invalid 400", badView.status === 400);

  // --- command ---
  const commandCompact = await h.request("POST", "/api/session/ses_root_a/command", { name: "compact", text: "" });
  ok("POST command compact 204", commandCompact.status === 204);
  const compactsAfter = h.state.compactCalls.length;
  const commandPrompt = await h.request("POST", "/api/session/ses_root_a/command", { name: "init", text: "please" });
  ok("POST command prompt 204", commandPrompt.status === 204);
  ok("command forwards /name text prompt", h.state.promptCalls.at(-1)?.text === "/init please");
  ok("compact command called compact", compactsAfter >= 2);

  // --- synthetic / context / todo / status / move / revert ---
  const synthetic = await h.request("POST", "/api/session/ses_root_a/synthetic", { text: "note text" });
  ok("POST synthetic 200", synthetic.status === 200);
  const syntheticData = (synthetic.json as { data: unknown }).data;
  ok("synthetic Session.Inbox.Synthetic schema", schema("Session.Inbox.Synthetic", syntheticData));
  const context = await h.request("GET", "/api/session/ses_root_a/context");
  ok(
    "GET context wrapper",
    context.status === 200 &&
      Array.isArray((context.json as { data: unknown[] }).data) &&
      (context.json as { data: unknown[] }).data.every((m) => schema("Session.Message.Info", m)),
  );
  const todo = await h.request("GET", "/api/session/ses_root_a/todo");
  ok("GET todo 200", todo.status === 200 && Array.isArray((todo.json as { data: unknown[] }).data));
  const status = await h.request("GET", "/api/session/ses_root_a/status");
  ok("GET status 200", status.status === 200 && typeof (status.json as { data?: unknown }).data === "object");
  const move = await h.request("POST", "/api/session/ses_root_a/move", { directory: dir });
  ok("POST move 501 standard error", move.status === 501 && (move.json as { _tag?: string })._tag === "NotImplementedError");
  const revert = await h.request("POST", "/api/session/ses_root_a/revert/stage", {});
  ok("POST revert 501 standard error", revert.status === 501 && (revert.json as { _tag?: string })._tag === "NotImplementedError");

  // --- delete ---
  const del = await h.request("DELETE", "/api/session/ses_root_d");
  ok("DELETE session 204", del.status === 204 && del.text === "");
  const gone = await h.request("GET", "/api/session/ses_root_d");
  ok("deleted session 404", gone.status === 404);

  // --- emitted V2 events all validate ---
  ok("events were emitted", h.state.events.length > 0);
  let allEventsValid = true;
  for (const { event } of h.state.events) {
    try {
      assertMatchesV2Event(event);
    } catch (err) {
      allEventsValid = false;
      ok(`event ${event.type} schema`, false, err instanceof Error ? err.message.slice(0, 800) : String(err));
      break;
    }
  }
  ok("all emitted events validate against V2Event", allEventsValid);
  const types = new Set(h.state.events.map((e) => e.event.type));
  for (const expected of [
    "session.renamed",
    "session.archived",
    "session.unarchived",
    "session.metadata.updated",
    "session.inbox.enqueued",
    "session.inbox.delivery.changed",
    "session.inbox.cancelled",
    "session.forked",
    "session.compaction.started",
    "session.compaction.ended",
    "session.agent.selected",
    "session.model.selected",
    "session.viewed",
    "session.created",
  ]) {
    ok(`emitted ${expected}`, types.has(expected));
  }
}

async function testMissingAgentHook(): Promise<void> {
  console.log("\n— agent hook missing —");
  const h = await startHarness({ withSetAgent: false });
  try {
    seedSession(h.state, {
      id: "ses_no_hook",
      directory: h.defaultDir,
      title: "No hook",
      created: 1,
      updated: 2,
    });
    const res = await h.request("POST", "/api/session/ses_no_hook/agent", { agent: "plan" });
    ok("POST agent without setAgent returns 501", res.status === 501);
    ok(
      "missing hook error is standard NotImplementedError",
      (res.json as { _tag?: string; message?: string })._tag === "NotImplementedError" &&
        typeof (res.json as { message?: string }).message === "string",
    );
    const after = await h.request("GET", "/api/session/ses_no_hook");
    ok("agent is not falsely switched", (after.json as { data: { agent?: string } }).data.agent === "build");
  } finally {
    await h.close();
  }
}

async function testDurableRequestedId(): Promise<void> {
  console.log("\n— durable requested-id alias across restart —");
  const first = await startHarness({ withDurableAlias: true });
  const state = first.state;
  const storedManager = first.manager;
  try {
    const created = await first.request("POST", "/api/session", {
      id: "ses_restart_probe",
      location: { directory: first.defaultDir },
    });
    ok(
      "create with requested id 200",
      created.status === 200 && (created.json as { data: { id: string } }).data.id === "ses_restart_probe",
    );
    const storedId = state.durableAliases?.get("ses_restart_probe");
    ok("alias recorded durably", typeof storedId === "string" && storedId !== "" && state.sessions.has(storedId));
    const before = await first.request("GET", "/api/session/ses_restart_probe");
    ok("GET requested id 200 before restart", before.status === 200);
  } finally {
    await first.close();
  }

  // Simulate an adapter restart: fresh routes/context, same manager state
  // (in-memory alias map inside routes-session is empty after restart).
  const second = await startHarness({
    reuse: { manager: storedManager ?? managerForReuse(state), state },
  });
  try {
    const after = await second.request("GET", "/api/session/ses_restart_probe");
    ok("GET requested id resolves after restart", after.status === 200);
    const data = (after.json as { data: { id: string } }).data;
    ok("public id still the requested id after restart", data.id === "ses_restart_probe");

    const replay = await second.request("POST", "/api/session", { id: "ses_restart_probe", location: { directory: second.defaultDir } });
    ok("idempotent replay after restart returns existing", replay.status === 200 && (replay.json as { data: { id: string } }).data.id === "ses_restart_probe");
    ok("replay did not create again", state.createCalls === 1);
  } finally {
    await second.close();
  }
}

/** Rebuild a manager over the surviving state (store side survived the restart). */
function managerForReuse(state: MockState): SessionManagerLike {
  const durable = {
    rememberAlias(id: string, alias: string): void {
      state.durableAliases?.set(alias, id);
      if (id !== "" && state.durablePublicIds !== undefined && !state.durablePublicIds.has(id)) {
        state.durablePublicIds.set(id, alias);
      }
    },
    resolveAlias(alias: string): string | undefined {
      return state.durableAliases?.get(alias);
    },
    getPublicId(id: string): string | undefined {
      return state.durablePublicIds?.get(id);
    },
  };
  const base = {
    async create(directory: string, title?: string): Promise<OCSession> {
      state.createCalls++;
      const now = Date.now();
      const info: OCSession = {
        id: `ses_${randomUUID().replaceAll("-", "")}`,
        projectID: directory,
        directory,
        title: title ?? "New session",
        version: "2.6.6",
        time: { created: now, updated: now },
      };
      state.sessions.set(info.id, {
        info,
        status: { type: "idle" },
        model: undefined,
        dormant: false,
        messages: [],
        todos: [],
      });
      return info;
    },
    list(directory?: string): OCSession[] {
      return [...state.sessions.values()].map((s) => s.info).filter((s) => directory === undefined || s.directory === directory);
    },
    listAll(): OCSession[] {
      return [...state.sessions.values()].map((s) => s.info);
    },
    get(id: string): ManagedSessionLike | undefined {
      return state.sessions.get(id);
    },
    async remove(id: string): Promise<boolean> {
      return state.sessions.delete(id);
    },
    async update(
      id: string,
      patch: { title?: string; archived?: number; metadata?: Record<string, unknown> },
    ): Promise<OCSession | undefined> {
      const s = state.sessions.get(id);
      if (s === undefined) return undefined;
      if (patch.title !== undefined) s.info.title = patch.title;
      if (patch.archived !== undefined) {
        if (patch.archived > 0) s.info.time.archived = patch.archived;
        else delete s.info.time.archived;
      }
      if (patch.metadata !== undefined) {
        if (Object.keys(patch.metadata).length > 0) s.info.metadata = patch.metadata;
        else delete s.info.metadata;
      }
      s.info.time.updated = Date.now();
      return s.info;
    },
    messages(id: string): OCMessageWithParts[] | undefined {
      return state.sessions.get(id)?.messages;
    },
    todos(id: string): OCTodo[] | undefined {
      return state.sessions.get(id)?.todos;
    },
    statuses(): Record<string, OCSessionStatus> {
      const out: Record<string, OCSessionStatus> = {};
      for (const [id, s] of state.sessions) out[id] = s.status;
      return out;
    },
    async abort(): Promise<boolean> {
      return true;
    },
    async setModel(): Promise<OCModelRef> {
      throw new Error("not needed");
    },
    async prompt(): Promise<void> {},
    async compact(): Promise<void> {},
    async fork(sessionId: string): Promise<OCSession> {
      const parent = state.sessions.get(sessionId);
      if (parent === undefined) throw new Error("unknown session");
      return parent.info;
    },
    async waitForTurn(): Promise<void> {},
    pendingPermissions() {
      return [];
    },
    replyPermission() {
      return true;
    },
    pendingQuestions() {
      return [];
    },
    replyQuestion() {
      return true;
    },
    rejectQuestion() {
      return true;
    },
  };
  return { ...base, ...durable } as SessionManagerLike;
}

/** The inbox is runtime state: after a restart it must be empty, never resurrected from history. */
async function testInboxRestart(): Promise<void> {
  console.log("\n— inbox across restart —");
  const first = await startHarness();
  const { manager, state } = first;
  let sessionID = "";
  try {
    const created = await first.request("POST", "/api/session", { location: { directory: first.defaultDir } });
    sessionID = (created.json as { data: { id: string } }).data.id;
    const prompt = await first.request("POST", `/api/session/${sessionID}/prompt`, { id: "msg_restart_1", text: "queued" });
    ok("prompt for restart test 200", prompt.status === 200);
    const inbox = (await first.request("GET", `/api/session/${sessionID}/inbox`)).json as { data: Array<{ id?: string }> };
    ok("queued item pending before restart", inbox.data.some((i) => i.id === "msg_restart_1"));
    const parked = await first.request("POST", `/api/session/${sessionID}/prompt`, { id: "msg_restart_park", text: "parked", resume: false });
    ok("parked prompt before restart 200", parked.status === 200);
    // Droid takes it into the turn; the runtime queue lets it go.
    const queue = state.steered.get(sessionID) ?? [];
    const at = queue.findIndex((e) => e.id === "msg_restart_1");
    if (at >= 0) queue.splice(at, 1);
  } finally {
    await first.close();
  }
  const second = await startHarness({ reuse: { manager, state } });
  try {
    const after = (await second.request("GET", `/api/session/${sessionID}/inbox`)).json as { data: Array<{ id?: string }> };
    ok("inbox is empty after restart", after.data.every((i) => i.id !== "msg_restart_1"));
    ok("parked resume:false prompt is still pending after restart", after.data.some((i) => i.id === "msg_restart_park"));
    const replay = await second.request("GET", `/api/session/${sessionID}/inbox`);
    ok("empty inbox replay 200", replay.status === 200);
  } finally {
    await second.close();
  }
}

/** Thinking tokens come from Droid's per-turn figures, never from a character count. */
async function testReasoningFromHistory(): Promise<void> {
  console.log("\n— reasoning tokens restored from history figures —");
  const dir = mkdtempSync(join(tmpdir(), "ocdroid-reasoning-"));
  try {
    const file = join(dir, "session.jsonl");
    const lines = [
      { type: "message", id: "u1", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "solve it" }] } },
      { type: "message", id: "notice1", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", systemNotice: true, visibility: "user_only", content: [{ type: "text", text: "Your Standard usage is used up, so this session switched model." }] } },
      { type: "message", id: "a1", timestamp: "2026-01-01T00:00:01Z", message: { role: "assistant", modelId: "glm-5.2", content: [{ type: "thinking", thinking: "hmm" }] } },
      { type: "message", id: "a2", timestamp: "2026-01-01T00:00:02Z", message: { role: "assistant", modelId: "glm-5.2", content: [{ type: "text", text: "answer" }] } },
      { type: "agent_turn_outcome", turnId: "t1", answerMessageId: "a2", reason: "completed" },
      { type: "agent_turn_figures", turnId: "t1", figures: { tokenUsage: { thinkingTokens: 42 } } },
      { type: "compaction_state", id: "c1", timestamp: "2026-01-01T00:00:03Z", summaryText: "short summary", summaryTokens: 258 },
    ];
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const messages = parseDroidSessionFile(file, "ses_test", "/tmp", "build", { providerID: "droid", modelID: "glm-5.2" }, "droid");
    const assistant = messages.filter((m) => m.info.role === "assistant");
    ok(
      "history reasoning attached to the turn answer",
      assistant.some((m) => (m.info as OCAssistantMessage).tokens.reasoning === 42),
      JSON.stringify(assistant.map((m) => (m.info as OCAssistantMessage).tokens)),
    );
    ok("reasoning text still parsed", assistant.some((m) => m.parts.some((p) => p.type === "reasoning")));
    const typedUsers = messages.filter((m) => m.info.role === "user" && !m.parts.some((p) => p.type === "compaction"));
    ok(
      "Droid runtime notices are not user messages",
      typedUsers.length === 1 && typedUsers[0]?.info.id === "msg_u1",
      JSON.stringify(typedUsers.map((m) => m.info.id)),
    );
    const summary = latestCompactionSummary(file);
    ok("compaction summary token count read from history", summary?.tokens === 258);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The durable alias/public-id map must survive a real SessionStore restart on disk. */
async function testSessionStoreAliasPersistence(): Promise<void> {
  console.log("\n— SessionStore alias/public-id across a real restart —");
  const dir = mkdtempSync(join(tmpdir(), "ocdroid-store-"));
  try {
    const store = new SessionStore(dir);
    store.set("ses_real_1", { droidSessionId: "droid-uuid-1", directory: "/tmp", metadata: { title: "t" } });
    store.rememberAlias("ses_real_1", "ses_client_1");
    ok("public id recorded", store.getPublicId("ses_real_1") === "ses_client_1");
    ok("alias resolves in-process", store.resolveAlias("ses_client_1") === "ses_real_1");

    const restarted = new SessionStore(dir); // fresh instance = adapter restart
    ok("alias resolves after restart", restarted.resolveAlias("ses_client_1") === "ses_real_1");
    ok("public id survives restart", restarted.getPublicId("ses_real_1") === "ses_client_1");

    restarted.set("ses_real_1", { droidSessionId: "droid-uuid-1", directory: "/tmp", metadata: { title: "t2" } });
    const afterMetadata = new SessionStore(dir);
    ok("metadata update keeps the alias", afterMetadata.resolveAlias("ses_client_1") === "ses_real_1");

    afterMetadata.remove("ses_real_1");
    const cleaned = new SessionStore(dir);
    ok("remove drops the alias", cleaned.resolveAlias("ses_client_1") === undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testBootstrapCapabilities(): Promise<void> {
  console.log("\n— bootstrap capabilities —");
  const capabilities: CapabilitiesServiceLike = {
    async listSkills(_directory: string) {
      return [
        {
          id: "skill_1",
          name: "My Skill",
          path: "C:/skills/my-skill/SKILL.md",
          content: "# hi",
          description: "desc",
          autoinvoke: true,
        },
      ];
    },
    async listMcpServers(_directory: string) {
      return [
        { name: "niubash", status: { status: "connected" as const }, title: "Niu Bash" },
        { name: "broken", status: { status: "failed" as const, error: "boom" } },
      ];
    },
    async setMcpServerEnabled(_directory: string, serverName: string, _enabled: boolean) {
      if (serverName === "niubash") return "ok";
      return "not_found";
    },
    notifyDirectoryUpdated() {},
  };

  const h = await startHarness({ capabilities });
  try {
    const skills = await h.request("GET", "/api/skill");
    ok("GET /api/skill 200 with capabilities", skills.status === 200 && wrapperV1(skills.json) !== undefined);
    const skillData = (skills.json as { data: unknown[] }).data;
    ok("skill list non-empty", Array.isArray(skillData) && skillData.length > 0);
    ok("skill items validate Skill.Info", skillData.every((s) => schema("Skill.Info", s)));

    const mcp = await h.request("GET", "/api/mcp");
    ok("GET /api/mcp 200 with capabilities", mcp.status === 200 && wrapperV1(mcp.json) !== undefined);
    const mcpData = (mcp.json as { data: unknown[] }).data;
    ok("mcp list non-empty", Array.isArray(mcpData) && mcpData.length > 0);
    ok("mcp items validate Mcp.Server", mcpData.every((s) => schema("Mcp.Server", s)));

    const connect = await h.request("POST", "/api/experimental/mcp/niubash/connect");
    ok("POST /api/experimental/mcp/niubash/connect 204", connect.status === 204 && connect.text === "");

    const disconnect = await h.request("POST", "/api/experimental/mcp/niubash/disconnect");
    ok("POST /api/experimental/mcp/niubash/disconnect 204", disconnect.status === 204 && disconnect.text === "");

    const missing = await h.request("POST", "/api/experimental/mcp/nope/connect");
    ok("POST /api/experimental/mcp/nope/connect 404", missing.status === 404);
    ok("missing MCP error schema", schema("McpServerNotFoundErrorEncoded", missing.json));
    const missingBody = missing.json as Record<string, unknown>;
    ok("missing MCP error _tag", missingBody._tag === "McpServerNotFoundError");
    ok("missing MCP error server field", missingBody.server === "nope");
  } finally {
    await h.close();
  }
}

async function main(): Promise<void> {
  testSerializers();

  const h = await startHarness();
  try {
    await testBootstrap(h);
    await testSessions(h);
  } finally {
    await h.close();
  }
  await testMissingAgentHook();
  await testDurableRequestedId();
  await testInboxRestart();
  await testReasoningFromHistory();
  await testSessionStoreAliasPersistence();
  await testBootstrapCapabilities();

  console.log(`\n${checks} checks, ${failures} failures`);
  if (failures > 0) process.exit(1);
}

await main();
