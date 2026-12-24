/**
 * The V2.6 HTTP dispatcher and WebSocket upgrade entry point.
 *
 * `createV2Router(ctx)` returns the request handler server.ts calls for every
 * `/api/*` request; `handleV2Upgrade(req, socket, head, ctx)` is the
 * `server.on("upgrade", ...)` counterpart. Both are thin shells around the
 * Track sub-routers registered on `ctx.subRouters` / `ctx.upgradeHandlers` —
 * Phase 1 tracks never import each other and Phase 2 only wires them here:
 *
 *   const ctx = createV2Context({ ... });          // real SessionManager etc.
 *   ctx.subRouters.push(routesBootstrap, routesSession, routesInteractive,
 *                       routesWorkspace, routesPty);
 *   ctx.upgradeHandlers.push(ptyUpgrade);
 *
 * While a Track is missing its router, requests to its well-known prefixes
 * fall through to a deterministic 501 `NotImplementedError` body instead of
 * an opaque 404, so Rune still shows a readable failure. Unknown paths are
 * 404 `NotFoundError`. Every response uses the standard
 * `{"_tag","message"}` error envelope (API-CONTRACT §0.1).
 */

import type { Duplex } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuth, type V2Auth } from "./auth.js";
import { DurableSequencer, type DurableSequencerLike } from "./sequencer.js";
import {
  directoryOf,
  V2_ERROR_TAGS,
  type SessionManagerLike,
  type BlobStoreLike,
  type FormBridgeLike,
  type PtyManagerLike,
  type TicketStore,
  type V2Catalog,
  type V2Context,
  type V2Envelope,
  type WorktreeManagerLike,
} from "./types.js";

export interface V2Router {
  /** Handle one `/api/*` request. Returns once the response has been sent. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL, path: string, method: string, directory: string): Promise<void>;
  /** Handle one WebSocket upgrade for `/api/*` connect endpoints. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
}

/** Track-owned prefixes: 501 (not 404) while no sub-router claims them. */
const TRACK_PREFIXES = [
  "/api/session",
  "/api/experimental/session",
  "/api/model",
  "/api/agent",
  "/api/provider",
  "/api/project",
  "/api/info",
  "/api/location",
  "/api/config",
  "/api/command",
  "/api/skill",
  "/api/mcp",
  "/api/experimental/mcp",
  "/api/experimental/client-mcp",
  "/api/plugin",
  "/api/reference",
  "/api/integration",
  "/api/credential",
  "/api/permission",
  "/api/form",
  "/api/fs",
  "/api/experimental/fs",
  "/api/experimental/blob",
  "/api/vcs",
  "/api/worktree",
  "/api/pty",
  "/api/experimental/persistent-pty",
  "/api/experimental/usage",
  "/api/event",
  "/api/experimental/flag",
  "/api/experimental/migration",
  "/api/experimental/machine",
  "/api/experimental/automation",
  "/api/experimental/push",
  "/api/experimental/generate",
] as const;

export function createV2Router(ctx: V2Context): V2Router {
  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
    method: string,
    directory: string,
  ): Promise<void> {
    if (method === "OPTIONS") {
      // Preflight: server.ts sets the CORS headers; just answer 204.
      res.writeHead(204).end();
      return;
    }
    if (!ctx.auth.requireBasic(req, res)) return;

    for (const sub of ctx.subRouters) {
      if (await sub(req, res, url, path, method, directory)) return;
    }

    if (TRACK_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) {
      ctx.sendError(
        res,
        501,
        V2_ERROR_TAGS.notImplemented,
        `${method} ${path} is not implemented yet (v2.6 track module not wired)`,
      );
      return;
    }
    ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `no route: ${method} ${path}`);
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    for (const handler of ctx.upgradeHandlers) {
      try {
        if (await handler(req, socket, head, new URL(req.url ?? "/", ctx.serverUrl))) return;
      } catch {
        socket.destroy();
        return;
      }
    }
    // No Track claimed the upgrade path — answer with a plain HTTP 404 and
    // drop the socket (it is no longer usable as a WebSocket).
    destroyWithStatus(socket, 404, V2_ERROR_TAGS.notFound, `no websocket route: ${req.url ?? ""}`);
  }

  return { handle, upgrade };
}

/**
 * `server.on("upgrade", ...)` entry point (Phase 2 wiring).
 * Signature per docs/v2.6/TASKS-PARALLEL.md Phase 0.
 */
export async function handleV2Upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ctx: V2Context): Promise<void> {
  const router = createV2Router(ctx);
  await router.upgrade(req, socket, head);
}

/** Write an HTTP error response onto a raw upgraded socket, then destroy it. */
function destroyWithStatus(socket: Duplex, status: number, tag: string, message: string): void {
  const body = JSON.stringify({ _tag: tag, message });
  if (socket.writable) {
    socket.end(`HTTP/1.1 ${status} ${status === 404 ? "Not Found" : "Error"}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  } else {
    socket.destroy();
  }
}

// ---------------------------------------------------------------------
// Context factory
// ---------------------------------------------------------------------

export interface V2ContextOptions {
  defaultDirectory: string;
  serverUrl: string;
  /** Defaults to "2.6.6"; OCDROID_V2_VERSION overrides at runtime (Phase 2). */
  v2Version?: string | undefined;
  /** Basic Auth password; defaults to OPENCODE_SERVER_PASSWORD (may be unset). */
  password?: string | undefined;
  sessions: SessionManagerLike;
  getCatalog: () => Promise<V2Catalog>;
  /**
   * Shared durable-seq source. When omitted, a fresh internal one is created
   * (correct for isolated route tests); server.ts injects the same instance
   * into the SSE translator so route-direct and translated events share one
   * per-aggregate counter.
   */
  durableSeq?: DurableSequencerLike | undefined;
  emitV2Event?: ((directory: string, event: V2Envelope) => void) | undefined;
  tickets?: TicketStore | undefined;
  auth?: V2Auth | undefined;
  forms?: FormBridgeLike | undefined;
  blobs?: BlobStoreLike | undefined;
  worktrees?: WorktreeManagerLike | undefined;
  ptys?: PtyManagerLike | undefined;
  permissions?: import("./types.js").PermissionStoreLike | undefined;
  capabilities?: import("./types.js").CapabilitiesServiceLike | undefined;
}

/**
 * Build the full V2Context: fills the body readers, response helpers and the
 * auth/ticket layer, and leaves the Track seams (subRouters/upgradeHandlers,
 * forms/blobs/worktrees/ptys) injectable so tests can mock each piece.
 */
export function createV2Context(opts: V2ContextOptions): V2Context {
  const auth = opts.auth ?? createAuth({ password: opts.password, tickets: opts.tickets });
  const tickets: TicketStore = opts.tickets ?? auth.tickets;
  return {
    defaultDirectory: opts.defaultDirectory,
    serverUrl: opts.serverUrl,
    v2Version: opts.v2Version ?? process.env.OCDROID_V2_VERSION?.trim() ?? "2.6.6",
    auth,
    tickets,
    sessions: opts.sessions,
    getCatalog: opts.getCatalog,
    durableSeq: opts.durableSeq ?? new DurableSequencer(),
    emitV2Event: opts.emitV2Event ?? (() => undefined),
    subRouters: [],
    upgradeHandlers: [],
    forms: opts.forms ?? (undefined as unknown as FormBridgeLike),
    blobs: opts.blobs ?? (undefined as unknown as BlobStoreLike),
    worktrees: opts.worktrees ?? (undefined as unknown as WorktreeManagerLike),
    ptys: opts.ptys ?? (undefined as unknown as PtyManagerLike),
    ...(opts.permissions !== undefined ? { permissions: opts.permissions } : {}),
    ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
    readJsonBody,
    readRawBody,
    sendJson,
    sendEmpty,
    sendError,
  };
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        if (chunks.length === 0) {
          if (process.env.OCDROID_DEBUG_BODY) debugBody(req, "<no body / empty>");
          return resolve({});
        }
        const text = Buffer.concat(chunks).toString("utf8");
        if (process.env.OCDROID_DEBUG_BODY) debugBody(req, text);
        resolve(JSON.parse(text));
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
    req.on("error", reject);
  });
}

function debugBody(req: IncomingMessage, text: string): void {
  try {
    const log = process.env.OCDROID_DEBUG_LOG ?? join(tmpdir(), "openchamber-droid-debug.log");
    if (process.env.OCDROID_DEBUG) {
      appendFileSync(log, `[body] ${new Date().toISOString()} ${req.method} ${req.url} ${text.slice(0, 4000)}\n`);
    }
  } catch {
    /* debugging aid only */
  }
}

async function readRawBody(req: IncomingMessage, maxBytes = 20 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

function sendEmpty(res: ServerResponse, status = 204): void {
  res.writeHead(status).end();
}

function sendError(res: ServerResponse, status: number, tag: string, message: string): void {
  sendJson(res, status, { _tag: tag, message });
}

export { directoryOf };
