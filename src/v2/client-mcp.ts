/**
 * OpenCode Desktop (Rune 2.6.6) client-hosted MCP bridge.
 *
 * Rune Desktop connects to `GET /api/experimental/client-mcp?location[directory]=...&name=...`
 * over WebSocket and serves client-side tools (e.g. its built-in browser panel's
 * 12 `browser_*` tools) as standard MCP JSON-RPC 2.0 messages (one message per
 * text frame). On `tools/call`, Rune reads `_meta["ai.opencode/sessionID"]` to
 * target the right session's side panel.
 *
 * Droid does not speak client-hosted WebSocket MCP directly and
 * `daemon.mcp.addServer` / `removeServer` mutates persistent user settings.
 * Instead, this module runs:
 *   1. `ClientMcpHub`: manages live WS connections from Rune scoped by directory.
 *   2. A loopback Streamable HTTP MCP server (`127.0.0.1:0/mcp/<token>`) registered
 *      per Droid session via `create()` / `resume()` `mcpServers`.
 *      - Passes Rune's raw JSON Schema `inputSchema` and `CallToolResult`
 *        (including `image` blocks from `browser_screenshot`) verbatim.
 *      - Injects `_meta["ai.opencode/sessionID"]` using the session's canonical
 *        public `ses_...` ID on every forwarded `tools/call`.
 *      - Pushes `notifications/tools/list_changed` over GET SSE when Rune
 *        connects, disconnects, or updates its tool list.
 */

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { WebSocket } from "ws";

export const DESKTOP_MCP_SERVER_NAME = "opencode_desktop";
export const DESKTOP_TOOL_PREFIX = `${DESKTOP_MCP_SERVER_NAME}___`;
export const CLIENT_MCP_NAME_RE = /^[a-zA-Z0-9_-]+$/;

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_BRIDGE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_LIST_PAGES = 16;
const SSE_HEARTBEAT_MS = 20_000;

/**
 * Strictly read-only client tools (no DOM mutation, navigation, JS eval, or CDP).
 * Marked with `readOnlyHint: true` only when Rune does not explicitly specify one,
 * so Droid can run them without prompting at Low autonomy or above.
 */
const READONLY_CLIENT_TOOLS = new Set([
  "browser_tabs",
  "browser_snapshot",
  "browser_screenshot",
  "browser_files",
  "browser_file",
]);

type Json = Record<string, unknown>;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface ClientMcpTool {
  name: string;
  description?: string;
  inputSchema: Json;
  annotations?: Json;
  [key: string]: unknown;
}

interface ResolvedTool {
  exposed: ClientMcpTool;
  conn: ClientConnection;
  originalName: string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ClientConnection {
  readonly id: string;
  readonly directory: string;
  readonly dirKey: string;
  readonly name: string;
  readonly ws: WebSocket;
  tools: ClientMcpTool[];
  status: "pending" | "connected";
  nextId: number;
  pending: Map<string | number, PendingRpc>;
  closed: boolean;
  ready: Promise<void>;
  refreshInFlight: Promise<void> | undefined;
}

interface BridgeSession {
  readonly token: string;
  readonly directory: string;
  readonly dirKey: string;
  readonly getPublicSessionId: () => string;
  readonly sseClients: Set<ServerResponse>;
}

export interface ClientMcpHubOptions {
  version?: string | undefined;
  /** Default 60s. */
  callTimeoutMs?: number | undefined;
  /** Optional SSE notifier fired when a client-mcp server connects/disconnects. */
  emitStatusChanged?: ((directory: string, serverName: string) => void) | undefined;
  /** Override enable flag; defaults to `OCDROID_CLIENT_MCP !== "0"`. */
  enabled?: boolean | undefined;
}

export function normalizeDirKey(directory: string): string {
  const abs = resolve(directory);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export function clientMcpTicketScope(directory: string, name: string): string {
  return `client-mcp:${normalizeDirKey(directory)}:${name}`;
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function isToolArray(raw: unknown): raw is ClientMcpTool[] {
  return Array.isArray(raw);
}

function withDefaultAnnotations(tool: ClientMcpTool): ClientMcpTool {
  if (!READONLY_CLIENT_TOOLS.has(tool.name)) return tool;
  const existing = isRecord(tool.annotations) ? tool.annotations : undefined;
  if (existing !== undefined && typeof existing.readOnlyHint === "boolean") return tool;
  return {
    ...tool,
    annotations: { ...(existing ?? {}), readOnlyHint: true },
  };
}

export class ClientMcpHub {
  readonly enabled: boolean;
  private readonly version: string;
  private readonly callTimeoutMs: number;
  private readonly emitStatusChanged: ((directory: string, serverName: string) => void) | undefined;
  /** dirKey -> (serverName -> active ClientConnection) */
  private readonly byDir = new Map<string, Map<string, ClientConnection>>();
  /** bridge token -> BridgeSession */
  private readonly bridgeSessions = new Map<string, BridgeSession>();
  private bridgeServer: Server | undefined;
  private bridgePort: number | undefined;
  private bridgeStartPromise: Promise<void> | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(opts: ClientMcpHubOptions = {}) {
    this.enabled = opts.enabled ?? process.env.OCDROID_CLIENT_MCP?.trim() !== "0";
    this.version = opts.version ?? "2.6.6";
    this.callTimeoutMs = opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.emitStatusChanged = opts.emitStatusChanged;
  }

  // -----------------------------------------------------------------
  // Rune client-mcp WebSocket side
  // -----------------------------------------------------------------

  attach(directory: string, name: string, ws: WebSocket): ClientConnection {
    const dirKey = normalizeDirKey(directory);
    let servers = this.byDir.get(dirKey);
    if (servers === undefined) {
      servers = new Map();
      this.byDir.set(dirKey, servers);
    }

    const previous = servers.get(name);
    if (previous !== undefined) {
      // Remove before closing so its close handler does not remove the replacement.
      servers.delete(name);
      this.disposeConnection(previous, "replaced by new client-mcp connection");
    }

    let markReady!: () => void;
    const ready = new Promise<void>((res) => {
      markReady = res;
    });

    const conn: ClientConnection = {
      id: randomBytes(8).toString("hex"),
      directory,
      dirKey,
      name,
      ws,
      tools: [],
      status: "pending",
      nextId: 1,
      pending: new Map(),
      closed: false,
      ready,
      refreshInFlight: undefined,
    };
    servers.set(name, conn);

    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      this.handleWsMessage(conn, raw.toString("utf8"));
    });

    ws.on("close", () => {
      this.handleWsClose(conn);
    });

    ws.on("error", () => {
      // close handler runs next
    });

    void this.initializeConnection(conn).finally(() => markReady());
    return conn;
  }

  private async initializeConnection(conn: ClientConnection): Promise<void> {
    try {
      await this.sendRpc(
        conn,
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "openchamber-droid-connector", version: this.version },
        },
        HANDSHAKE_TIMEOUT_MS,
      );
      if (conn.closed) return;
      this.sendNotification(conn, "notifications/initialized");
      await this.refreshTools(conn);
      if (conn.closed) return;
      conn.status = "connected";
      this.emitStatus(conn.directory, conn.name);
      this.notifyListChanged(conn.dirKey);
    } catch (err) {
      if (!conn.closed) {
        console.error(
          `[client-mcp] handshake failed for ${conn.name} (${conn.directory}):`,
          err instanceof Error ? err.message : err,
        );
        try {
          conn.ws.close(1011, "mcp initialize failed");
        } catch {
          /* already closing */
        }
      }
    }
  }

  private async refreshTools(conn: ClientConnection): Promise<void> {
    if (conn.closed) return;
    if (conn.refreshInFlight !== undefined) return conn.refreshInFlight;
    const task = (async () => {
      const collected: ClientMcpTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const result = await this.sendRpc(
          conn,
          "tools/list",
          cursor !== undefined ? { cursor } : {},
          HANDSHAKE_TIMEOUT_MS,
        );
        if (conn.closed) return;
        if (isRecord(result) && isToolArray(result.tools)) {
          for (const raw of result.tools) {
            if (!isRecord(raw) || typeof raw.name !== "string" || raw.name === "") continue;
            const inputSchema = isRecord(raw.inputSchema) ? raw.inputSchema : { type: "object", properties: {} };
            collected.push({ ...raw, name: raw.name, inputSchema });
          }
          const next = typeof result.nextCursor === "string" && result.nextCursor !== "" ? result.nextCursor : undefined;
          if (next === undefined) break;
          cursor = next;
        } else {
          break;
        }
      }
      if (!conn.closed) {
        conn.tools = collected;
      }
    })().finally(() => {
      conn.refreshInFlight = undefined;
    });
    conn.refreshInFlight = task;
    return task;
  }

  private handleWsMessage(conn: ClientConnection, text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const msg of messages) {
      if (!isRecord(msg)) continue;
      const hasId = "id" in msg && msg.id !== undefined && msg.id !== null;
      const hasMethod = typeof msg.method === "string";

      if (hasId && !hasMethod) {
        // Response to an outbound request.
        const id = msg.id as string | number;
        const pending = conn.pending.get(id);
        if (pending === undefined) continue;
        conn.pending.delete(id);
        clearTimeout(pending.timer);
        if (isRecord(msg.error)) {
          const message = typeof msg.error.message === "string" ? msg.error.message : "client-mcp error";
          const code = typeof msg.error.code === "number" ? msg.error.code : -32000;
          const err = new ClientMcpRpcError(code, message, msg.error.data);
          pending.reject(err);
        } else {
          pending.resolve(msg.result);
        }
        continue;
      }

      if (hasMethod && !hasId) {
        if (msg.method === "notifications/tools/list_changed") {
          void this.refreshTools(conn)
            .then(() => {
              if (!conn.closed) this.notifyListChanged(conn.dirKey);
            })
            .catch(() => undefined);
        }
        continue;
      }

      if (hasMethod && hasId) {
        const id = msg.id as string | number;
        if (msg.method === "ping") {
          this.sendRaw(conn, { jsonrpc: "2.0", id, result: {} });
        } else {
          this.sendRaw(conn, rpcError(id, -32601, `Method not found: ${msg.method}`));
        }
      }
    }
  }

  private handleWsClose(conn: ClientConnection): void {
    const servers = this.byDir.get(conn.dirKey);
    const active = servers?.get(conn.name);
    const wasCurrent = active?.id === conn.id;
    this.disposeConnection(conn, "client-mcp connection closed");
    if (wasCurrent && servers !== undefined) {
      servers.delete(conn.name);
      if (servers.size === 0) this.byDir.delete(conn.dirKey);
      this.emitStatus(conn.directory, conn.name);
      this.notifyListChanged(conn.dirKey);
    }
  }

  private disposeConnection(conn: ClientConnection, reason: string): void {
    if (conn.closed) return;
    conn.closed = true;
    for (const [, p] of conn.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    conn.pending.clear();
    try {
      if (conn.ws.readyState === conn.ws.OPEN || conn.ws.readyState === conn.ws.CONNECTING) {
        conn.ws.close(1000, reason);
      }
    } catch {
      /* already closed */
    }
  }

  private sendRaw(conn: ClientConnection, payload: unknown): void {
    if (conn.closed || conn.ws.readyState !== conn.ws.OPEN) return;
    try {
      conn.ws.send(JSON.stringify(payload));
    } catch {
      /* close handler will clean up */
    }
  }

  private sendNotification(conn: ClientConnection, method: string, params?: unknown): void {
    this.sendRaw(conn, params !== undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method });
  }

  private sendRpc(conn: ClientConnection, method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (conn.closed || conn.ws.readyState !== conn.ws.OPEN) {
      return Promise.reject(new Error("client-mcp socket is not open"));
    }
    const id = conn.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (!conn.pending.delete(id)) return;
        rejectPromise(new Error(`client-mcp request timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      conn.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      this.sendRaw(conn, { jsonrpc: "2.0", id, method, params });
    });
  }

  private emitStatus(directory: string, serverName: string): void {
    try {
      this.emitStatusChanged?.(directory, serverName);
    } catch {
      /* SSE fanout must never break WS lifecycle */
    }
  }

  // -----------------------------------------------------------------
  // Tool aggregation & forwarding
  // -----------------------------------------------------------------

  private activeConnections(dirKey: string): ClientConnection[] {
    const servers = this.byDir.get(dirKey);
    if (servers === undefined) return [];
    return [...servers.values()].filter((c) => !c.closed);
  }

  private async waitPendingHandshakes(dirKey: string): Promise<void> {
    const pending = this.activeConnections(dirKey).filter((c) => c.status === "pending");
    if (pending.length === 0) return;
    await Promise.allSettled(pending.map((c) => c.ready));
  }

  private resolveTools(dirKey: string): ResolvedTool[] {
    const conns = this.activeConnections(dirKey);
    const counts = new Map<string, number>();
    for (const conn of conns) {
      for (const tool of conn.tools) {
        counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
      }
    }
    const out: ResolvedTool[] = [];
    for (const conn of conns) {
      for (const tool of conn.tools) {
        const collides = (counts.get(tool.name) ?? 0) > 1;
        const exposedName = collides ? `${conn.name}__${tool.name}` : tool.name;
        out.push({
          exposed: { ...withDefaultAnnotations(tool), name: exposedName },
          conn,
          originalName: tool.name,
        });
      }
    }
    return out;
  }

  listToolsForDirectory(directory: string): ClientMcpTool[] {
    return this.resolveTools(normalizeDirKey(directory)).map((r) => r.exposed);
  }

  listServersForDirectory(directory: string): Array<{ name: string; status: { status: "connected" | "pending" }; toolCount: number }> {
    return this.activeConnections(normalizeDirKey(directory)).map((c) => ({
      name: c.name,
      status: { status: c.status },
      toolCount: c.tools.length,
    }));
  }

  async callTool(
    directory: string,
    exposedName: string,
    args: unknown,
    meta: Json,
  ): Promise<unknown> {
    const dirKey = normalizeDirKey(directory);
    await this.waitPendingHandshakes(dirKey);
    const match = this.resolveTools(dirKey).find((r) => r.exposed.name === exposedName);
    if (match === undefined) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `OpenCode Desktop client tool '${exposedName}' is not currently connected for this workspace.`,
          },
        ],
      };
    }
    return this.sendRpc(
      match.conn,
      "tools/call",
      {
        name: match.originalName,
        arguments: isRecord(args) ? args : {},
        _meta: meta,
      },
      this.callTimeoutMs,
    );
  }

  // -----------------------------------------------------------------
  // Per-session loopback Streamable HTTP MCP server (consumed by Droid)
  // -----------------------------------------------------------------

  async registerSessionBridge(binding: {
    directory: string;
    getPublicSessionId: () => string;
  }): Promise<
    | {
        config: {
          name: string;
          type: "http";
          url: string;
          headers: Array<{ name: string; value: string }>;
          oauth: false;
        };
        unregister: () => void;
      }
    | undefined
  > {
    if (!this.enabled || this.closed) return undefined;
    await this.ensureBridgeServer();
    const token = randomBytes(24).toString("hex");
    const session: BridgeSession = {
      token,
      directory: binding.directory,
      dirKey: normalizeDirKey(binding.directory),
      getPublicSessionId: binding.getPublicSessionId,
      sseClients: new Set(),
    };
    this.bridgeSessions.set(token, session);
    return {
      config: {
        name: DESKTOP_MCP_SERVER_NAME,
        type: "http",
        url: `http://127.0.0.1:${this.bridgePort}/mcp/${token}`,
        headers: [],
        oauth: false,
      },
      unregister: () => this.unregisterSession(token),
    };
  }

  unregisterSession(token: string): void {
    const session = this.bridgeSessions.get(token);
    if (session === undefined) return;
    this.bridgeSessions.delete(token);
    for (const res of session.sseClients) {
      try {
        res.end();
      } catch {
        /* already closed */
      }
    }
    session.sseClients.clear();
  }

  private async ensureBridgeServer(): Promise<void> {
    if (this.bridgePort !== undefined) return;
    this.bridgeStartPromise ??= new Promise<void>((resolvePromise, rejectPromise) => {
      const server = createServer((req, res) => {
        void this.handleBridgeRequest(req, res);
      });
      server.once("error", rejectPromise);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        this.bridgeServer = server;
        this.bridgePort = typeof addr === "object" && addr !== null ? addr.port : 0;
        this.heartbeatTimer = setInterval(() => {
          for (const session of this.bridgeSessions.values()) {
            for (const res of session.sseClients) {
              if (!res.writableEnded) res.write(": heartbeat\n\n");
            }
          }
        }, SSE_HEARTBEAT_MS);
        this.heartbeatTimer.unref?.();
        resolvePromise();
      });
    });
    return this.bridgeStartPromise;
  }

  private notifyListChanged(dirKey: string): void {
    const frame = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`;
    for (const session of this.bridgeSessions.values()) {
      if (session.dirKey !== dirKey) continue;
      for (const res of session.sseClients) {
        if (!res.writableEnded) res.write(frame);
      }
    }
  }

  private async handleBridgeRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/mcp\/([a-f0-9]+)$/.exec(url.pathname);
    if (match === null) {
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
      return;
    }
    const session = this.bridgeSessions.get(match[1]!);
    if (session === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "unknown mcp session" }));
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "DELETE") {
      for (const sse of session.sseClients) {
        try {
          sse.end();
        } catch {
          /* already ended */
        }
      }
      session.sseClients.clear();
      res.writeHead(204).end();
      return;
    }

    if (method === "GET") {
      const accept = String(req.headers.accept ?? "");
      if (!accept.includes("text/event-stream")) {
        res.writeHead(405, { Allow: "POST, GET, DELETE" }).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      session.sseClients.add(res);
      req.on("close", () => {
        session.sseClients.delete(res);
      });
      return;
    }

    if (method !== "POST") {
      res.writeHead(405, { Allow: "POST, GET, DELETE" }).end();
      return;
    }

    let body: unknown;
    try {
      body = await readJson(req, MAX_BRIDGE_BODY_BYTES);
    } catch (err) {
      const status = err instanceof BodyTooLargeError ? 413 : 400;
      res
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(rpcError(null, -32700, err instanceof Error ? err.message : "invalid JSON")));
      return;
    }

    const isBatch = Array.isArray(body);
    const items: unknown[] = isBatch ? (body as unknown[]) : [body];
    const responses: JsonRpcResponse[] = [];
    let isInitialize = false;

    for (const item of items) {
      if (!isRecord(item)) {
        responses.push(rpcError(null, -32600, "Invalid Request"));
        continue;
      }
      const rpc = item as JsonRpcRequest;
      const hasId = "id" in rpc && rpc.id !== undefined && rpc.id !== null;
      if (rpc.method === "initialize") isInitialize = true;
      const reply = await this.handleBridgeRpc(session, rpc);
      if (hasId && reply !== undefined) responses.push(reply);
    }

    if (responses.length === 0) {
      res.writeHead(202).end();
      return;
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (isInitialize) headers["Mcp-Session-Id"] = session.token;
    res.writeHead(200, headers).end(JSON.stringify(isBatch ? responses : responses[0]));
  }

  private async handleBridgeRpc(session: BridgeSession, req: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
    const id = req.id !== undefined && req.id !== null ? req.id : null;
    const method = req.method;
    if (typeof method !== "string") {
      return id === null ? undefined : rpcError(id, -32600, "Invalid Request");
    }
    if (id === null) {
      // Notifications (e.g. notifications/initialized) produce no response.
      return undefined;
    }

    const params = isRecord(req.params) ? req.params : {};
    switch (method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : "2025-03-26";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: DESKTOP_MCP_SERVER_NAME, version: this.version },
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list": {
        await this.waitPendingHandshakes(session.dirKey);
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: this.listToolsForDirectory(session.directory) },
        };
      }
      case "tools/call": {
        const toolName = typeof params.name === "string" ? params.name : "";
        if (toolName === "") return rpcError(id, -32602, "tools/call requires params.name");
        const incomingMeta = isRecord(params._meta) ? params._meta : {};
        const publicSessionId = session.getPublicSessionId();
        const meta: Json = {
          ...incomingMeta,
          ...(publicSessionId !== "" ? { "ai.opencode/sessionID": publicSessionId } : {}),
        };
        try {
          const result = await this.callTool(session.directory, toolName, params.arguments, meta);
          return { jsonrpc: "2.0", id, result };
        } catch (err) {
          if (err instanceof ClientMcpRpcError) {
            return rpcError(id, err.code, err.message, err.data);
          }
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
            },
          };
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const servers of this.byDir.values()) {
      for (const conn of servers.values()) this.disposeConnection(conn, "server shutting down");
    }
    this.byDir.clear();
    for (const token of [...this.bridgeSessions.keys()]) this.unregisterSession(token);
    if (this.bridgeServer !== undefined) {
      const server = this.bridgeServer;
      this.bridgeServer = undefined;
      await new Promise<void>((res) => server.close(() => res()));
    }
  }
}

class ClientMcpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "ClientMcpRpcError";
  }
}

class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
  }
}

function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectPromise(new BodyTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolvePromise(text === "" ? {} : JSON.parse(text));
      } catch (err) {
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on("error", rejectPromise);
  });
}
