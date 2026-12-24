/**
 * Tests for OpenCode Desktop (Rune 2.6.6) client-mcp WS ⇄ HTTP MCP bridge:
 *   - OpenAPI 2.6.6 contract checks for POST /api/experimental/client-mcp/token
 *     and emitted `mcp.status.changed` events
 *   - Auth & single-use ticket scope isolation (directory + name)
 *   - Full WS handshake, dynamic list_changed propagation, raw JSON Schema &
 *     image CallToolResult passthrough, `_meta["ai.opencode/sessionID"]`
 *     injection with lazy publicId resolution
 *   - Directory isolation, tool name collision disambiguation, reconnect race
 *   - `mapTool` unwrapping of `opencode_desktop___browser_*`
 *
 *   npx tsx contrib/client-mcp.test.ts
 */

import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";
import {
  ClientMcpHub,
  DESKTOP_MCP_SERVER_NAME,
  DESKTOP_TOOL_PREFIX,
} from "../src/v2/client-mcp.js";
import { createClientMcpRoutes, createClientMcpUpgradeHandler } from "../src/v2/routes-client-mcp.js";
import { createV2Context, createV2Router, handleV2Upgrade } from "../src/v2/router.js";
import type { SessionManagerLike, V2Envelope } from "../src/v2/types.js";
import { mapTool } from "../src/droid-map.js";
import {
  assertDoesNotMatchSchema,
  assertMatchesSchema,
  assertMatchesV2Event,
} from "./v26-contract-harness.js";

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

function eq(name: string, actual: unknown, expected: unknown): void {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  ok(name, pass, pass ? "" : `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
}

const PASSWORD = "test-client-mcp-pass";
const BASIC = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`;

async function startTestServer(opts: { enabled?: boolean; defaultDir?: string } = {}): Promise<{
  server: Server;
  url: string;
  wsUrl: string;
  hub: ClientMcpHub;
  events: Array<{ directory: string; event: V2Envelope }>;
  close: () => Promise<void>;
}> {
  const defaultDirectory = opts.defaultDir ?? "/workspace/alpha";
  const events: Array<{ directory: string; event: V2Envelope }> = [];
  const hub = new ClientMcpHub({
    version: "2.6.6",
    enabled: opts.enabled ?? true,
    callTimeoutMs: 5_000,
    emitStatusChanged: (directory, serverName) => {
      events.push({
        directory,
        event: {
          id: `evt_test_${events.length + 1}`,
          created: Date.now(),
          type: "mcp.status.changed",
          location: { directory },
          data: { server: serverName },
        },
      });
    },
  });

  const ctx = createV2Context({
    defaultDirectory,
    serverUrl: "http://127.0.0.1:0",
    password: PASSWORD,
    sessions: {} as SessionManagerLike,
    getCatalog: async () => ({ providers: [], defaults: {} }),
  });
  ctx.subRouters.push(createClientMcpRoutes(ctx, hub));
  ctx.upgradeHandlers.push(createClientMcpUpgradeHandler(ctx, hub));
  const router = createV2Router(ctx);

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", ctx.serverUrl);
    const dir =
      url.searchParams.get("location[directory]") ??
      url.searchParams.get("directory") ??
      defaultDirectory;
    void router.handle(req, res, url, url.pathname, (req.method ?? "GET").toUpperCase(), dir);
  });
  server.on("upgrade", (req, socket, head) => {
    void handleV2Upgrade(req, socket, head, ctx);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}`;
  ctx.serverUrl = url;
  return {
    server,
    url,
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    hub,
    events,
    close: async () => {
      await hub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface MockToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

interface MockRuneClient {
  ws: WebSocket;
  calls: Array<{ name: string; arguments: unknown; _meta: unknown }>;
  notifications: string[];
  setTools: (tools: MockToolDef[]) => void;
  close: () => Promise<void>;
}

async function connectMockRune(
  wsUrl: string,
  tools: MockToolDef[],
  opts: {
    headers?: Record<string, string>;
    onCall?: (params: { name: string; arguments: unknown; _meta: unknown }) => unknown;
  } = {},
): Promise<MockRuneClient> {
  let currentTools = tools;
  const calls: Array<{ name: string; arguments: unknown; _meta: unknown }> = [];
  const notifications: string[] = [];

  const ws = new WebSocket(wsUrl, opts.headers ? { headers: opts.headers } : undefined);

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString("utf8")) as {
      id?: number | string;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (msg.method === "initialize" && msg.id !== undefined) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "mock-rune", version: "2.6.6" },
          },
        }),
      );
      return;
    }
    if (msg.method === "notifications/initialized") {
      notifications.push(msg.method);
      return;
    }
    if (msg.method === "tools/list" && msg.id !== undefined) {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: currentTools } }));
      return;
    }
    if (msg.method === "tools/call" && msg.id !== undefined) {
      const p = {
        name: String(msg.params?.name ?? ""),
        arguments: msg.params?.arguments,
        _meta: msg.params?._meta,
      };
      calls.push(p);
      const result = opts.onCall
        ? opts.onCall(p)
        : { content: [{ type: "text", text: `ok:${p.name}` }] };
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  return {
    ws,
    calls,
    notifications,
    setTools: (next) => {
      currentTools = next;
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
    },
    close: async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

function expectUpgradeStatus(wsUrl: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, headers ? { headers } : undefined);
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      res.resume();
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error(`expected HTTP rejection, got open for ${wsUrl}`));
    });
    ws.once("error", () => {
      // unexpected-response fires first
    });
  });
}

async function rpcPost(url: string, body: unknown): Promise<{ status: number; json: Record<string, unknown>; sessionId: string | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    sessionId: res.headers.get("mcp-session-id"),
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return cond();
}

async function main(): Promise<void> {
  console.log("\n-- client-mcp token & upgrade auth/contracts --");
  const srv = await startTestServer();
  try {
    // 1. Token auth & validation
    const noAuth = await fetch(`${srv.url}/api/experimental/client-mcp/token?name=browser`, {
      method: "POST",
      headers: { "x-opencode-ticket": "1" },
    });
    eq("token without Basic Auth -> 401", noAuth.status, 401);

    const noMarker = await fetch(`${srv.url}/api/experimental/client-mcp/token?name=browser`, {
      method: "POST",
      headers: { Authorization: BASIC },
    });
    eq("token without x-opencode-ticket: 1 -> 403", noMarker.status, 403);

    const badName = await fetch(`${srv.url}/api/experimental/client-mcp/token?name=bad%20name!`, {
      method: "POST",
      headers: { Authorization: BASIC, "x-opencode-ticket": "1" },
    });
    eq("token with invalid name -> 400", badName.status, 400);

    const tokenRes = await fetch(
      `${srv.url}/api/experimental/client-mcp/token?name=browser&location%5Bdirectory%5D=${encodeURIComponent("/workspace/alpha")}`,
      {
        method: "POST",
        headers: { Authorization: BASIC, "x-opencode-ticket": "1" },
      },
    );
    eq("valid token -> 200", tokenRes.status, 200);
    const tokenBody = (await tokenRes.json()) as { location: { directory: string }; data: { ticket: string; expires_in: number } };
    assertMatchesSchema("PtyTicket.ConnectToken", tokenBody.data);
    assertMatchesSchema("Location.PublicRef", tokenBody.location);
    assertDoesNotMatchSchema("PtyTicket.ConnectToken", { ...tokenBody.data, extra: true });
    ok("token response matches OpenAPI schema (positive & negative)", true);

    // 2. Plain HTTP GET rejected
    const plainGet = await fetch(`${srv.url}/api/experimental/client-mcp?name=browser`, {
      headers: { Authorization: BASIC },
    });
    eq("plain GET on upgrade path -> 400", plainGet.status, 400);

    // 3. Upgrade auth & ticket scope isolation
    const wsNoAuth = await expectUpgradeStatus(`${srv.wsUrl}/api/experimental/client-mcp?name=browser`);
    eq("WS upgrade without auth -> 401", wsNoAuth, 401);

    const wsBadName = await expectUpgradeStatus(`${srv.wsUrl}/api/experimental/client-mcp?name=a/b`, {
      Authorization: BASIC,
    });
    eq("WS upgrade invalid name -> 400", wsBadName, 400);

    const wsWrongName = await expectUpgradeStatus(
      `${srv.wsUrl}/api/experimental/client-mcp?name=other&location%5Bdirectory%5D=${encodeURIComponent("/workspace/alpha")}&ticket=${encodeURIComponent(tokenBody.data.ticket)}`,
    );
    eq("WS upgrade ticket wrong name -> 403", wsWrongName, 403);

    // Issue a fresh ticket and verify single-use consumption
    const tokenRes2 = await fetch(
      `${srv.url}/api/experimental/client-mcp/token?name=browser&location%5Bdirectory%5D=${encodeURIComponent("/workspace/alpha")}`,
      {
        method: "POST",
        headers: { Authorization: BASIC, "x-opencode-ticket": "1" },
      },
    );
    const ticket2 = ((await tokenRes2.json()) as { data: { ticket: string } }).data.ticket;

    // Register per-session bridge BEFORE Rune connects (lazy public ID updates later)
    console.log("\n-- WS ⇄ HTTP MCP bridge loop --");
    let currentPublicId = "ses_internal_tmp";
    const alphaBridge = await srv.hub.registerSessionBridge({
      directory: "/workspace/alpha",
      getPublicSessionId: () => currentPublicId,
    });
    ok("alpha bridge registered", alphaBridge !== undefined && alphaBridge.config.name === DESKTOP_MCP_SERVER_NAME);
    const alphaUrl = alphaBridge!.config.url;

    const betaBridge = await srv.hub.registerSessionBridge({
      directory: "/workspace/beta",
      getPublicSessionId: () => "ses_beta_public",
    });
    const betaUrl = betaBridge!.config.url;

    // Initialize bridge before Rune connects
    const init = await rpcPost(alphaUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "droid-test", version: "1.0" } },
    });
    eq("bridge initialize -> 200", init.status, 200);
    ok("bridge advertises listChanged", ((init.json.result as { capabilities?: { tools?: { listChanged?: boolean } } }).capabilities?.tools?.listChanged) === true);
    ok("bridge returns Mcp-Session-Id", init.sessionId !== null && init.sessionId.length > 0);

    const notif = await rpcPost(alphaUrl, { jsonrpc: "2.0", method: "notifications/initialized" });
    eq("bridge notification -> 202", notif.status, 202);

    const emptyList = await rpcPost(alphaUrl, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    eq("tools/list before Rune connects is empty", (emptyList.json.result as { tools: unknown[] }).tools, []);

    // Open SSE notification stream on alpha bridge
    const sseAbort = new AbortController();
    const sseChunks: string[] = [];
    const sseRes = await fetch(alphaUrl, {
      headers: { Accept: "text/event-stream" },
      signal: sseAbort.signal,
    });
    eq("bridge SSE GET -> 200", sseRes.status, 200);
    const sseReader = (async () => {
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseChunks.push(dec.decode(value, { stream: true }));
        }
      } catch {
        /* aborted at end */
      }
    })();

    // Connect mock Rune using the single-use ticket
    const rune = await connectMockRune(
      `${srv.wsUrl}/api/experimental/client-mcp?name=browser&location%5Bdirectory%5D=${encodeURIComponent("/workspace/alpha")}&ticket=${encodeURIComponent(ticket2)}`,
      [
        {
          name: "browser_tabs",
          description: "List tabs",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "browser_open",
          description: "Open URL",
          inputSchema: {
            type: "object",
            properties: {
              url: { oneOf: [{ type: "string" }, { const: "about:blank" }] },
            },
            required: ["url"],
          },
        },
        {
          name: "browser_snapshot",
          description: "Snapshot",
          inputSchema: { type: "object", properties: { tabID: { type: "string" } } },
          annotations: { readOnlyHint: false },
        },
        {
          name: "browser_screenshot",
          description: "Screenshot",
          inputSchema: { type: "object", properties: { tabID: { type: "string" } } },
        },
      ],
      {
        onCall: (p) => {
          if (p.name === "browser_screenshot") {
            return {
              content: [
                { type: "text", text: '{"width":10,"height":10}' },
                { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
              ],
            };
          }
          return { content: [{ type: "text", text: JSON.stringify({ echoed: p }) }] };
        },
      },
    );

    // Replaying ticket2 must fail with 403
    const replay = await expectUpgradeStatus(
      `${srv.wsUrl}/api/experimental/client-mcp?name=browser&location%5Bdirectory%5D=${encodeURIComponent("/workspace/alpha")}&ticket=${encodeURIComponent(ticket2)}`,
    );
    eq("replayed ticket -> 403", replay, 403);

    ok("Rune received notifications/initialized", await waitFor(() => rune.notifications.includes("notifications/initialized")));
    ok("SSE pushed list_changed on connect", await waitFor(() => sseChunks.join("").includes("notifications/tools/list_changed")));
    ok("mcp.status.changed emitted", await waitFor(() => srv.events.length >= 1));
    assertMatchesV2Event(srv.events[0]!.event);
    ok("mcp.status.changed matches OpenAPI V2Event schema", true);

    // Verify tools/list preserves schema and annotation precedence
    const listRes = await rpcPost(alphaUrl, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    const tools = (listRes.json.result as { tools: MockToolDef[] }).tools;
    eq("alpha sees 4 tools", tools.length, 4);
    const tabsTool = tools.find((t) => t.name === "browser_tabs");
    const openTool = tools.find((t) => t.name === "browser_open");
    const snapTool = tools.find((t) => t.name === "browser_snapshot");
    eq("browser_tabs gets default readOnlyHint: true", tabsTool?.annotations?.readOnlyHint, true);
    eq("browser_open keeps no readOnlyHint", openTool?.annotations?.readOnlyHint, undefined);
    eq("browser_snapshot keeps explicit readOnlyHint: false", snapTool?.annotations?.readOnlyHint, false);
    eq(
      "browser_open preserves raw JSON Schema oneOf",
      (openTool?.inputSchema.properties as { url: unknown }).url,
      { oneOf: [{ type: "string" }, { const: "about:blank" }] },
    );

    // Update public ID lazily AFTER bridge registration — verify tools/call uses canonical public ID
    currentPublicId = "ses_canonical_public_123";
    const callRes = await rpcPost(alphaUrl, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "browser_open",
        arguments: { url: "http://127.0.0.1:3000" },
        _meta: { traceId: "t1" },
      },
    });
    eq("tools/call succeeded", callRes.status, 200);
    eq("Rune received canonical public sessionID in _meta", rune.calls[0]?._meta, {
      traceId: "t1",
      "ai.opencode/sessionID": "ses_canonical_public_123",
    });

    // Image content block passthrough
    const shotRes = await rpcPost(alphaUrl, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "browser_screenshot", arguments: { tabID: "tab_1" } },
    });
    const shotContent = (shotRes.json.result as { content: Array<{ type: string; data?: string; mimeType?: string }> }).content;
    eq("browser_screenshot preserves image block", shotContent[1], {
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    });

    // Directory isolation
    const betaList = await rpcPost(betaUrl, { jsonrpc: "2.0", id: 6, method: "tools/list" });
    eq("beta workspace sees 0 tools from alpha", (betaList.json.result as { tools: unknown[] }).tools, []);
    const betaCall = await rpcPost(betaUrl, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "browser_tabs", arguments: {} },
    });
    eq("beta workspace cannot call alpha tool", (betaCall.json.result as { isError?: boolean }).isError, true);

    // Dynamic list_changed from Rune
    sseChunks.length = 0;
    rune.setTools([
      { name: "browser_tabs", description: "List tabs v2", inputSchema: { type: "object", properties: {} } },
    ]);
    ok("SSE pushed list_changed on dynamic update", await waitFor(() => sseChunks.join("").includes("notifications/tools/list_changed")));
    ok(
      "tools/list reflects updated tool list",
      await waitFor(() => srv.hub.listToolsForDirectory("/workspace/alpha").length === 1),
    );

    // Name collision disambiguation across two client-mcp servers
    const rune2 = await connectMockRune(
      `${srv.wsUrl}/api/experimental/client-mcp?name=extra&location%5Bdirectory%5D=${encodeURIComponent("/workspace/alpha")}`,
      [{ name: "browser_tabs", description: "Extra tabs", inputSchema: { type: "object", properties: {} } }],
      { headers: { Authorization: BASIC } },
    );
    ok(
      "collision disambiguates tool names",
      await waitFor(() => {
        const names = srv.hub.listToolsForDirectory("/workspace/alpha").map((t) => t.name).sort();
        return JSON.stringify(names) === JSON.stringify(["browser__browser_tabs", "extra__browser_tabs"]);
      }),
    );
    await rpcPost(alphaUrl, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "extra__browser_tabs", arguments: {} },
    });
    eq("disambiguated call routes to extra server", rune2.calls[0]?.name, "browser_tabs");

    // Reconnect replacing existing server should NOT lose the replacement when old closes
    const rune3 = await connectMockRune(
      `${srv.wsUrl}/api/experimental/client-mcp?name=extra&location%5Bdirectory%5D=${encodeURIComponent("/workspace/alpha")}`,
      [{ name: "only_v3", description: "v3", inputSchema: { type: "object", properties: {} } }],
      { headers: { Authorization: BASIC } },
    );
    ok(
      "replacement socket stays active",
      await waitFor(() => srv.hub.listToolsForDirectory("/workspace/alpha").some((t) => t.name === "only_v3")),
    );

    // Cleanup SSE & clients
    sseAbort.abort();
    await sseReader;
    await rune.close();
    await rune2.close();
    await rune3.close();
    ok(
      "disconnect clears tools",
      await waitFor(() => srv.hub.listToolsForDirectory("/workspace/alpha").length === 0),
    );
  } finally {
    await srv.close();
  }

  // Disabled flag
  console.log("\n-- disabled flag & mapTool --");
  const disabledSrv = await startTestServer({ enabled: false });
  try {
    const res = await fetch(`${disabledSrv.url}/api/experimental/client-mcp/token?name=browser`, {
      method: "POST",
      headers: { Authorization: BASIC, "x-opencode-ticket": "1" },
    });
    eq("disabled token route -> 501", res.status, 501);
    const bridge = await disabledSrv.hub.registerSessionBridge({
      directory: "/workspace/alpha",
      getPublicSessionId: () => "ses_x",
    });
    eq("disabled hub returns undefined bridge", bridge, undefined);
  } finally {
    await disabledSrv.close();
  }

  // mapTool
  const openMapped = mapTool(`${DESKTOP_TOOL_PREFIX}browser_open`, { url: "http://localhost:5173" });
  eq("opencode_desktop___browser_open -> browser_open", openMapped.tool, "browser_open");
  eq("browser_open title is URL", openMapped.title, "http://localhost:5173");
  const cdpMapped = mapTool(`${DESKTOP_TOOL_PREFIX}browser_cdp`, { method: "Runtime.evaluate" });
  eq("browser_cdp title is method", cdpMapped.title, "Runtime.evaluate");

  console.log(`\nTotal: ${checks} checks, ${failures} failures`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
