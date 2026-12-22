/**
 * Phase 0 self-check: contract harness + auth + router skeleton.
 *
 *   npm run v26-contract
 *
 * Proves that
 *  1. the 2.6.6 OpenAPI document compiles and its key schemas validate real
 *     objects (and reject the malformed ones the old v2.ts used to emit),
 *  2. HTTP Basic Auth + single-use tickets behave per API-CONTRACT §0.1,
 *  3. the v2 router dispatches to injected sub-routers and answers
 *     unimplemented routes with standard 404/501 error bodies,
 *  4. WebSocket upgrades authenticate (Basic or single-use ticket).
 *
 * Run against the real schemas only — no skip, no loosened schema.
 */

import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, type Socket, type AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  assertDoesNotMatchSchema,
  assertMatchesSchema,
  assertMatchesV2Event,
  compiledCount,
  getSchemaValidator,
  schemaCount,
} from "./v26-contract-harness.js";
import { MemoryTicketStore, createAuth } from "../src/v2/auth.js";
import { createV2Context, createV2Router, handleV2Upgrade } from "../src/v2/router.js";
import { directoryOf, type V2Context } from "../src/v2/types.js";

let failures = 0;
let checks = 0;

interface HttpResult {
  status: number;
  body: string;
}

function ok(name: string, cond: boolean, detail = ""): void {
  checks++;
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failures++;
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function expectThrows(name: string, fn: () => void, match?: RegExp): void {
  try {
    fn();
    ok(name, false, "expected an assertion failure but none was thrown");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ok(name, match === undefined || match.test(message), match === undefined ? message : `${message.slice(0, 160)}`);
  }
}

/** Assert the schema rejects `data` — the inverse contract for negative tests. */
function expectRejected(name: string, schema: string, data: unknown, why = ""): void {
  try {
    assertDoesNotMatchSchema(schema, data, why);
    ok(name, true);
  } catch (err) {
    ok(name, false, err instanceof Error ? err.message.slice(0, 200) : String(err));
  }
}

function basicHeader(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
}

// ---------------------------------------------------------------------
// 1. Contract harness: compile + positive + negative
// ---------------------------------------------------------------------

function testHarness(): void {
  console.log("\n— OpenAPI 2.6.6 harness —");
  ok("spec document loaded", schemaCount() > 500, `${schemaCount()} schemas`);

  // Compile every schema the Phase 1 tracks will assert against.
  const KEY_SCHEMAS = [
    "ServerInfo",
    "Location.PublicInfo",
    "Project",
    "ConfigShell.Option",
    "Provider.Info",
    "Model.Info",
    "Agent.Info",
    "Session.Info",
    "Session.Message.Info",
    "SessionsResponse",
    "SessionMessagesResponse",
    "Session.Inbox.User",
    "Permission.Request",
    "Form.Info",
    "Form.Answer",
    "Blob.Info",
    "FileSystem.Entry",
    "FileDiff.Info",
    "Vcs.Info",
    "UsageLimits.Info",
    "Pty",
    "PtyTicket.ConnectToken",
    "PersistentPty.Info",
    "PersistentPty.Snapshot",
    "PersistentPty.ReadResult",
    "V2Event",
  ];
  for (const name of KEY_SCHEMAS) {
    try {
      getSchemaValidator(name);
      ok(`compiles "${name}"`, true);
    } catch (err) {
      ok(`compiles "${name}"`, false, err instanceof Error ? err.message : String(err));
    }
  }
  ok("validators compiled", compiledCount() >= KEY_SCHEMAS.length, `${compiledCount()} compiled`);

  // --- positive: legal 2.6.6 objects ---
  try {
    assertMatchesSchema("Provider.Info", {
      id: "droid",
      name: "Factory Droid",
      activation: "enabled",
      package: "@factory/droid",
    });
    ok("Provider.Info with package validates", true);
  } catch (err) {
    ok("Provider.Info with package validates", false, String(err).slice(0, 200));
  }

  try {
    assertMatchesSchema("Model.Info", {
      id: "glm-4.6",
      modelID: "glm-4.6",
      providerID: "droid",
      name: "GLM 4.6",
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 0 },
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      status: "active",
      enabled: true,
      limit: { context: 200_000, output: 32_000 },
    });
    ok("Model.Info validates", true);
  } catch (err) {
    ok("Model.Info validates", false, String(err).slice(0, 200));
  }

  try {
    assertMatchesSchema("Agent.Info", {
      id: "build",
      name: "build",
      request: { settings: {}, headers: {}, body: {} },
      mode: "primary",
      hidden: false,
      permissions: [],
    });
    ok("Agent.Info (request/permissions, no options) validates", true);
  } catch (err) {
    ok("Agent.Info (request/permissions, no options) validates", false, String(err).slice(0, 200));
  }

  try {
    assertMatchesSchema("Session.Info", {
      id: "ses_abc123",
      projectID: "proj",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1_700_000_000_000, updated: 1_700_000_000_001 },
      location: { directory: "/home/u/proj" },
      title: "New session",
    });
    ok("Session.Info validates", true);
  } catch (err) {
    ok("Session.Info validates", false, String(err).slice(0, 200));
  }

  // The tool content block exactly as API-CONTRACT §2.2 prescribes it.
  try {
    assertMatchesSchema("Session.Message.Info", {
      id: "msg_abc",
      time: { created: 1_700_000_000_000 },
      type: "assistant",
      agent: "build",
      model: { id: "glm-4.6", providerID: "droid" },
      content: [
        {
          type: "tool",
          id: "call_1",
          name: "bash",
          executed: false,
          time: { created: 1_700_000_000_000, ran: 1_700_000_000_001, completed: 1_700_000_000_500 },
          state: {
            status: "completed",
            input: { command: "ls" },
            content: [{ type: "text", text: "file.txt" }],
          },
        },
      ],
    });
    ok("assistant message with strict tool block validates", true);
  } catch (err) {
    ok("assistant message with strict tool block validates", false, String(err).slice(0, 300));
  }

  try {
    assertMatchesSchema("Permission.Request", {
      id: "per_abc",
      sessionID: "ses_abc123",
      action: "bash",
      resources: ["**/*.sh"],
      save: ["**/*.sh"],
    });
    ok("Permission.Request validates", true);
  } catch (err) {
    ok("Permission.Request validates", false, String(err).slice(0, 200));
  }

  try {
    assertMatchesSchema("Form.Info", {
      id: "frm_abc",
      sessionID: "ses_abc123",
      title: "Choose",
      fields: [
        { type: "string", key: "q_0", options: [{ value: "Yes", label: "Yes" }], custom: true },
        { type: "multiselect", key: "q_1", options: [{ value: "a", label: "A" }], custom: true },
      ],
    });
    ok("Form.Info validates", true);
  } catch (err) {
    ok("Form.Info validates", false, String(err).slice(0, 200));
  }

  try {
    assertMatchesSchema("PersistentPty.Info", {
      id: "pty_abc",
      title: "Terminal",
      command: "/bin/bash",
      args: [],
      cwd: "/home/u/proj",
      status: "running",
      pid: 4242,
      sessionID: "ses_abc123",
      userTitle: null,
      foregroundProcess: null,
      size: { cols: 80, rows: 24 },
      output: { head: 0, tail: 42 },
    });
    ok("PersistentPty.Info validates", true);
  } catch (err) {
    ok("PersistentPty.Info validates", false, String(err).slice(0, 200));
  }

  // --- SSE frames through the V2Event anyOf ---
  try {
    assertMatchesV2Event({
      id: "evt_abc",
      created: 1_700_000_000_000,
      type: "session.created",
      location: { directory: "/home/u/proj" },
      durable: { aggregateID: "ses_abc123", seq: 1, version: 1 },
      data: {
        sessionID: "ses_abc123",
        projectID: "proj",
        location: { directory: "/home/u/proj" },
        slug: "new-session",
        version: "2.6.6",
      },
    });
    ok("session.created SSE frame validates", true);
  } catch (err) {
    ok("session.created SSE frame validates", false, String(err).slice(0, 300));
  }

  try {
    assertMatchesV2Event({
      id: "evt_def",
      created: 1_700_000_000_000,
      type: "session.idle",
      location: { directory: "/home/u/proj" },
      data: { sessionID: "ses_abc123" },
    });
    ok("non-durable session.idle frame validates", true);
  } catch (err) {
    ok("non-durable session.idle frame validates", false, String(err).slice(0, 300));
  }

  try {
    assertMatchesV2Event({
      id: "evt_ghi",
      created: 1_700_000_000_000,
      type: "form.created",
      location: { directory: "/home/u/proj" },
      data: {
        form: {
          id: "frm_abc",
          sessionID: "ses_abc123",
          title: "Choose",
          fields: [{ type: "string", key: "q_0" }],
        },
      },
    });
    ok("form.created SSE frame validates", true);
  } catch (err) {
    ok("form.created SSE frame validates", false, String(err).slice(0, 300));
  }

  // --- negative: the exact malformations this migration is about ---
  expectRejected("Provider without package is rejected", "Provider.Info", {
    id: "droid",
    name: "Factory Droid",
    activation: "enabled",
  }, "missing package");

  expectRejected("Provider with extra legacy field is rejected", "Provider.Info", {
    id: "droid",
    name: "Factory Droid",
    activation: "enabled",
    package: "@factory/droid",
    options: {},
  }, "unexpected options");

  expectRejected("Tool content block with extra callID is rejected", "Session.Message.Info", {
    id: "msg_abc",
    time: { created: 1_700_000_000_000 },
    type: "assistant",
    agent: "build",
    model: { id: "glm-4.6", providerID: "droid" },
    content: [
      {
        type: "tool",
        id: "call_1",
        name: "bash",
        callID: "call_1", // legacy duplicate — Rust client fails on this
        tool: "bash",
        executed: false,
        time: { created: 1_700_000_000_000 },
        state: { status: "streaming", input: "" },
      },
    ],
  }, "legacy callID");

  expectRejected("Tool content block without time.created is rejected", "Session.Message.Assistant.Tool", {
    type: "tool",
    id: "call_1",
    name: "bash",
    state: { status: "streaming", input: "" },
    time: {},
  }, "missing time.created");

  expectRejected("Agent.Info missing request/permissions is rejected", "Agent.Info", {
    id: "build",
    name: "build",
    mode: "primary",
    hidden: false,
    options: {},
  }, "missing request/permissions");

  expectRejected("Session.Info missing tokens is rejected", "Session.Info", {
    id: "ses_abc123",
    projectID: "proj",
    cost: 0,
    time: { created: 1, updated: 1 },
    location: { directory: "/x" },
  }, "missing tokens");

  expectRejected("durable event without durable is rejected", "V2Event", {
    id: "evt_abc",
    created: 1_700_000_000_000,
    type: "session.renamed",
    location: { directory: "/home/u/proj" },
    data: { sessionID: "ses_abc123", title: "renamed" },
  }, "session.renamed is durable");

  expectRejected("durable with wrong version enum is rejected", "V2Event", {
    id: "evt_def",
    created: 1_700_000_000_000,
    type: "session.deleted",
    location: { directory: "/home/u/proj" },
    durable: { aggregateID: "ses_abc123", seq: 0, version: 1 }, // session.deleted encodes version 2
    data: { sessionID: "ses_abc123" },
  }, "wrong version enum");

  expectRejected("unknown event type is rejected by V2Event", "V2Event", {
    id: "evt_x",
    created: 1_700_000_000_000,
    type: "session.nonsense",
    location: { directory: "/home/u/proj" },
    data: {},
  }, "unknown type");

  expectRejected("Session.ID pattern enforced", "Session.Info", {
    id: "not-ses-prefixed",
    projectID: "proj",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    location: { directory: "/x" },
  }, "id must match ^ses");

  expectThrows("unknown schema name gives a helpful error", () => {
    assertMatchesSchema("Provider.Foo", {});
  }, /unknown OpenAPI schema/);
}

// ---------------------------------------------------------------------
// 2. auth.ts unit checks
// ---------------------------------------------------------------------

function testAuth(): void {
  console.log("\n— auth / TicketStore —");
  const tickets = new MemoryTicketStore();

  // scope isolation + single use
  const t1 = tickets.issue("pty_a", 60);
  ok("ticket issued is non-empty", t1.length > 8);
  ok("consume with matching scope works", tickets.consume("pty_a", t1) === true);
  ok("consume is single-use", tickets.consume("pty_a", t1) === false);
  ok("foreign ticket rejected", tickets.consume("pty_a", "tkt_nope") === false);

  const t2 = tickets.issue("pty_b", 60);
  ok("scope isolation: a's ticket fails for b", tickets.consume("pty_b", t1) === false && tickets.consume("pty_a", t2) === false);
  tickets.consume("pty_b", t2);

  const auth = createAuth({ password: "s3cret", tickets });
  ok("auth enabled with password", auth.enabled === true);
  // explicit "" must defeat the ambient OPENCODE_SERVER_PASSWORD
  const authOff = createAuth({ password: "" });
  ok("auth disabled with explicit empty password", authOff.enabled === false);
}

async function testAuthAsync(): Promise<void> {
  const tickets = new MemoryTicketStore();
  const t3 = tickets.issue("pty_c", 0.02); // 20 ms ttl
  await sleep(40);
  ok("expired ticket rejected", tickets.consume("pty_c", t3) === false);

  const t4 = tickets.issue("pty_d", 0.05);
  ok("live ticket accepted before expiry", tickets.consume("pty_d", t4) === true);

  // sweep: many expired tickets do not accumulate
  for (let i = 0; i < 50; i++) tickets.issue(`pty_${i}`, 0.01);
  await sleep(40);
  tickets.issue("pty_final", 60); // triggers sweep
  ok("expired tickets swept", tickets.size <= 1, `size=${tickets.size}`);
}

// ---------------------------------------------------------------------
// 3. router integration over a real HTTP server
// ---------------------------------------------------------------------

const MOCK_SESSIONS = {
  create: async () => ({}),
  list: () => [],
  listAll: () => [],
  get: () => undefined,
  remove: async () => false,
  update: async () => undefined,
  messages: () => undefined,
  todos: () => undefined,
  statuses: () => ({}),
  abort: async () => false,
  setModel: async () => ({ providerID: "droid", modelID: "m" }),
  prompt: async () => undefined,
  compact: async () => undefined,
  fork: async () => ({}),
  waitForTurn: async () => undefined,
  pendingPermissions: () => [],
  replyPermission: () => false,
  pendingQuestions: () => [],
  replyQuestion: () => false,
  rejectQuestion: () => false,
} as unknown as V2Context["sessions"];

function mockContext(password: string | undefined, directory: string): V2Context {
  return createV2Context({
    defaultDirectory: directory,
    serverUrl: "http://127.0.0.1:0",
    // "" overrides any ambient OPENCODE_SERVER_PASSWORD (this dev box has one set).
    password: password ?? "",
    sessions: MOCK_SESSIONS,
    getCatalog: async () => ({ providers: [], defaults: {} }),
  });
}

async function request(server: Server, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<HttpResult> {
  const addr = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, { method, headers });
  return { status: res.status, body: await res.text() };
}

async function upgradeSocket(server: Server, path: string, headers: string[] = []): Promise<{ status: number | null; body: string }> {
  const addr = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const socket: Socket = netConnect(addr.port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${addr.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${headers.join("\r\n")}\r\n\r\n`,
      );
    });
    let buf = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("upgrade socket timeout"));
    }, 3000);
    socket.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      if (buf.includes("\r\n\r\n")) {
        clearTimeout(timer);
        const status = /^HTTP\/1\.1 (\d{3})/.exec(buf)?.[1] ?? null;
        resolve({ status: status === null ? null : Number(status), body: buf });
        socket.destroy();
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function testRouter(): Promise<void> {
  console.log("\n— router dispatch & auth over real HTTP —");
  const directory = "/home/u/proj";

  // unauthenticated mode
  {
    const ctx = mockContext(undefined, directory);
    ok("directoryOf resolves location[directory] first", directoryOf(new URL("http://x/api?location%5Bdirectory%5D=%2Fa&directory=%2Fb"), { headers: {} } as unknown as IncomingMessage, directory) === "/a");
    ok("directoryOf falls back to header then default", directoryOf(new URL("http://x/api"), { headers: { "x-opencode-directory": "/hdr" } } as unknown as IncomingMessage, directory) === "/hdr" && directoryOf(new URL("http://x/api"), { headers: {} } as unknown as IncomingMessage, directory) === directory);

    const server = await serveRouter(ctx);
    try {
      const known = await request(server, "/api/info");
      ok("known prefix without track module → 501", known.status === 501 && known.body.includes('"_tag":"NotImplementedError"'), `${known.status} ${known.body.slice(0, 120)}`);
      const unknown = await request(server, "/api/nope");
      ok("unknown path → 404 standard body", unknown.status === 404 && unknown.body.includes('"_tag":"NotFoundError"'), `${unknown.status}`);
      const opts = await request(server, "/api/session", {}, "OPTIONS");
      ok("OPTIONS short-circuits to 204", opts.status === 204);
    } finally {
      await stop(server);
    }
  }

  // password-enabled mode
  {
    const ctx = mockContext("s3cret", directory);
    const server = await serveRouter(ctx);
    try {
      const noAuth = await request(server, "/api/info");
      ok("401 without credentials", noAuth.status === 401 && noAuth.body.includes('"_tag":"UnauthorizedError"'), `${noAuth.status}`);
      const wrong = await request(server, "/api/info", { Authorization: basicHeader("opencode", "wrong") });
      ok("401 with wrong password", wrong.status === 401);
      const wrongUser = await request(server, "/api/info", { Authorization: basicHeader("other", "s3cret") });
      ok("401 with wrong username", wrongUser.status === 401);
      const good = await request(server, "/api/info", { Authorization: basicHeader("opencode", "s3cret") });
      ok("501 with correct credentials (track not wired)", good.status === 501 && good.body.includes('"_tag":"NotImplementedError"'), `${good.status}`);

      // sub-router dispatch
      ctx.subRouters.push((req, res, url, path, method, dir) => {
        if (method === "GET" && path === "/api/session") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [], cursor: null, gotDir: dir }));
          return true;
        }
        if (method === "POST" && path === "/api/echo") {
          void ctx.readJsonBody(req).then((body) => {
            ctx.sendJson(res, 200, { echoed: body, dir });
          });
          return true;
        }
        return false;
      });
      const listed = await request(server, "/api/session", { Authorization: basicHeader("opencode", "s3cret") });
      ok("registered sub-router handles its route", listed.status === 200 && listed.body.includes('"data":[]'), `${listed.status} ${listed.body.slice(0, 80)}`);
      ok("sub-router receives resolved directory", listed.body.includes("/home/u/proj"), listed.body.slice(0, 120));
      const echoed = await request(server, "/api/echo", { Authorization: basicHeader("opencode", "s3cret"), "Content-Type": "application/json" }, "POST");
      ok("readJsonBody works through ctx", echoed.status === 200 && echoed.body.includes('"echoed"'), echoed.body.slice(0, 80));
      const passthrough = await request(server, "/api/info", { Authorization: basicHeader("opencode", "s3cret") });
      ok("unclaimed route still falls through to 501", passthrough.status === 501);
    } finally {
      await stop(server);
    }
  }
}

async function serveRouter(ctx: V2Context): Promise<Server> {
  const router = createV2Router(ctx);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    void router.handle(req, res, url, path, req.method ?? "GET", directoryOf(url, req, ctx.defaultDirectory));
  });
  server.on("upgrade", (req, socket, head) => {
    void handleV2Upgrade(req, socket, head, ctx);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

async function stop(server: Server): Promise<void> {
  // Upgrade-test sockets linger half-open after the fake 101 responses; make
  // close() deterministic instead of waiting on the event loop to drain.
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function testUpgrade(): Promise<void> {
  console.log("\n— WebSocket upgrade auth —");
  // no handler registered: clean 404, socket answered with an HTTP response
  {
    const ctx = mockContext(undefined, "/x");
    const server = await serveRouter(ctx);
    try {
      const res = await upgradeSocket(server, "/api/experimental/persistent-pty/pty_a/connect");
      ok("upgrade without handler → 404", res.status === 404 && res.body.includes("NotFoundError"), String(res.status));
    } finally {
      await stop(server);
    }
  }

  // ticket-based upgrade auth (the Rune Desktop flow)
  {
    const ctx = mockContext("s3cret", "/x");
    ctx.upgradeHandlers.push((req, socket, _head, url) => {
      const scope = /\/persistent-pty\/([^/?]+)/.exec(url.pathname)?.[1] ?? /\/pty\/([^/?]+)/.exec(url.pathname)?.[1];
      const verdict = ctx.auth.checkUpgrade(req, url, scope);
      if (!verdict.ok) {
        socket.end(`HTTP/1.1 ${verdict.status} Err\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 0\r\n\r\n`);
        return true;
      }
      socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      return true;
    });
    const server = await serveRouter(ctx);
    try {
      const noTicket = await upgradeSocket(server, "/api/experimental/persistent-pty/pty_a/connect");
      ok("upgrade without ticket/password → 401", noTicket.status === 401, String(noTicket.status));

      const ticket = ctx.tickets.issue("pty_a", 60);
      const good = await upgradeSocket(server, `/api/experimental/persistent-pty/pty_a/connect?ticket=${ticket}`);
      ok("upgrade with valid ticket → 101", good.status === 101, String(good.status));
      const replay = await upgradeSocket(server, `/api/experimental/persistent-pty/pty_a/connect?ticket=${ticket}`);
      ok("ticket replay rejected → 403", replay.status === 403, String(replay.status));
      const foreign = await upgradeSocket(server, `/api/experimental/persistent-pty/pty_OTHER/connect?ticket=${ctx.tickets.issue("pty_a", 60)}`);
      ok("ticket scoped to another pty rejected → 403", foreign.status === 403, String(foreign.status));

      const basic = await upgradeSocket(server, "/api/experimental/persistent-pty/pty_a/connect", [`Authorization: ${basicHeader("opencode", "s3cret")}`]);
      ok("upgrade with Basic auth → 101", basic.status === 101, String(basic.status));
      const wrongBasic = await upgradeSocket(server, "/api/experimental/persistent-pty/pty_a/connect", [`Authorization: ${basicHeader("opencode", "nope")}`]);
      ok("upgrade with wrong password → 401", wrongBasic.status === 401, String(wrongBasic.status));
    } finally {
      await stop(server);
    }
  }

  // no password configured: upgrades pass through
  {
    const ctx = mockContext(undefined, "/x");
    let reached = false;
    ctx.upgradeHandlers.push((_req, socket) => {
      reached = true;
      socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      return true;
    });
    const server = await serveRouter(ctx);
    try {
      await upgradeSocket(server, "/api/experimental/persistent-pty/pty_a/connect");
      ok("open mode: upgrade reaches handler", reached);
    } finally {
      await stop(server);
    }
  }
}

// ---------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("Phase 0 self-check (v2.6 contract harness / auth / router)");
  try {
    testHarness();
    testAuth();
    await testAuthAsync();
    await testRouter();
    await testUpgrade();
  } catch (err) {
    failures++;
    console.error("❌ unexpected error during self-check:", err);
    process.exitCode = 1;
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) {
    console.log(`❌ ${failures} failures`);
    process.exitCode = 1;
  } else {
    console.log("✅ all Phase 0 checks passed");
  }
}

void main();
