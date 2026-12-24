/**
 * HTTP + SSE server exposing the OpenCode API subset (M1) backed by Droid.
 *
 * V1 routes (OpenChamber 1.24.x surface) live here; every `/api/*` request and
 * WebSocket upgrade is delegated to the modular `src/v2/` dispatcher
 * (OpenCode 2.6.6 / Rune Desktop surface, see docs/v2.6/).
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionManager } from "./sessions.js";
import { attachmentsOf } from "./attachments.js";
import { agentDescription, getAgentName, getExposedAgentNames } from "./agent-name.js";
import { loadCatalog, recordContextLimit, type Catalog } from "./catalog.js";
import { getDaemon, stopDaemon } from "./daemon.js";
import { PermissionStore } from "./permission-store.js";
import { CapabilitiesService } from "./v2/capabilities.js";
import {
  createV2Context,
  createV2Router,
  handleV2Upgrade,
  type V2Router,
} from "./v2/router.js";
import { DurableSequencer } from "./v2/sequencer.js";
import { createServerConnectedEvent, V2EventTranslator, V2EventTypeFilter } from "./v2/events.js";
import { FormBridge } from "./v2/forms.js";
import { BlobStore } from "./v2/blobs.js";
import { WorktreeManager } from "./v2/worktree.js";
import { PtyManager } from "./v2/pty-manager.js";
import { createBootstrapRoutes } from "./v2/routes-bootstrap.js";
import { createSessionRoutes } from "./v2/routes-session.js";
import { createInteractiveRoutes } from "./v2/routes-interactive.js";
import { createWorkspaceRoutes, type WorkspaceRoutesHandler } from "./v2/routes-workspace.js";
import { createPtyRoutes } from "./v2/routes-pty.js";
import { createPtyUpgradeHandler } from "./v2/pty-ws.js";
import { ClientMcpHub } from "./v2/client-mcp.js";
import { createClientMcpRoutes, createClientMcpUpgradeHandler } from "./v2/routes-client-mcp.js";
import type { V2Envelope } from "./v2/types.js";
import type { OCEvent, OCModelRef, OCPromptBody, OCSession } from "./types.js";

const DEBUG_LOG = process.env.OCDROID_DEBUG_LOG ?? join(tmpdir(), "openchamber-droid-debug.log");

// This connector is not opencode — it only implements an OpenCode API subset.
// OpenChamber reads /global/health's `version` as the installed opencode version
// and offers an update when it trails the latest release. Advertising the SDK
// contract version (1.18.31) made every adapter profile look permanently
// outdated, and the resulting "update" then failed with "Unknown installation
// method". Report no version so upgrade-status returns available:null and the UI
// shows no prompt. Set OCDROID_OPENCODE_COMPAT_VERSION to advertise one on purpose.
const OPENCODE_COMPAT_VERSION = process.env.OCDROID_OPENCODE_COMPAT_VERSION?.trim() || null;

const REVERT_UNSUPPORTED_MESSAGE =
  "Factory Droid does not support in-place session revert/unrevert. Use Fork to branch from an earlier message, and use git or Factory App Rewind to restore files.";

/** Extract an explicit archive/unarchive update from a PATCH body (`null` or `0` unarchives). */
function archivedFromBody(time: { archived?: number | null } | undefined): number | undefined {
  if (time === undefined || !("archived" in time)) return undefined;
  if (time.archived === null) return 0;
  return typeof time.archived === "number" && Number.isFinite(time.archived) ? time.archived : undefined;
}

/**
 * `archived` list filter per SDK v2 (`boolean | "true" | "false"`):
 * "true" keeps only archived sessions, "false" only live ones, absent = all.
 */
function applyArchivedFilter(sessions: OCSession[], archived: string | null) {
  if (archived === "true") return sessions.filter((s) => s.time.archived !== undefined);
  if (archived === "false") return sessions.filter((s) => s.time.archived === undefined);
  return sessions;
}

function debugLog(line: string): void {
  if (process.env.OCDROID_DEBUG) appendFileSync(DEBUG_LOG, line + "\n");
}

/** A PATCH `metadata` must be a plain object; anything else is ignored rather than wiping what is stored. */
function metadataFromBody(raw: unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
}

function variantFromBody(model: { variant?: unknown } | undefined): string | undefined {
  return typeof model?.variant === "string" && model.variant !== "" ? model.variant : undefined;
}

/** v2 prompt bodies carry `model:{providerID, id|modelID}`; adapt to OCModelRef. */
function modelRefFromBody(model: { providerID?: string; id?: string; modelID?: string } | undefined): OCModelRef | undefined {
  if (!model || typeof model.providerID !== "string") return undefined;
  const modelID = typeof model.id === "string" ? model.id : typeof model.modelID === "string" ? model.modelID : undefined;
  if (modelID === undefined) return undefined;
  return { providerID: model.providerID, modelID };
}

export interface AdapterServerOptions {
  port: number;
  host: string;
  /** Fallback directory when requests carry no ?directory= param. */
  defaultDirectory: string;
  /**
   * Inject a SessionManager (tests). Defaults to the real Droid-backed one,
   * whose event sink is wired to this server's broadcast.
   */
  sessions?: SessionManager | undefined;
  /** Inject a catalog loader (tests). Defaults to the real Droid catalog. */
  getCatalog?: (() => Promise<Catalog>) | undefined;
}

/** SSE subscriber: protocol flavor plus the parsed `types` whitelist (v2). */
interface SseSubscription {
  flavor: "v1" | "v2";
  filter: V2EventTypeFilter | undefined;
}

export class AdapterServer {
  private server: Server;
  private sessions: SessionManager;
  /** SSE subscribers tagged by protocol flavor: v1 (`/event`) or v2 (`/api/event`). */
  private sseClients = new Map<ServerResponse, SseSubscription>();
  /** Shared per-aggregate durable.seq source (translator + routes). */
  private readonly durableSeq = new DurableSequencer();
  private v2events: V2EventTranslator;
  private ctx: ReturnType<typeof createV2Context>;
  private v2Router: V2Router;
  private workspaceRoutes: WorkspaceRoutesHandler | undefined;
  private readonly clientMcp: ClientMcpHub;
  /** Raw sockets handed to upgrade handlers, so stop() can reclaim them. */
  private readonly upgradeSockets = new Set<Duplex>();
  private catalogPromise: Promise<Catalog> | undefined;
  private loadedCatalog: Catalog | undefined;
  private actualPort: number | undefined;
  private stopped = false;

  constructor(private options: AdapterServerOptions) {
    this.sessions =
      options.sessions ??
      new SessionManager((directory, event) => this.broadcast(directory, event), undefined, options.defaultDirectory);
    if (options.sessions !== undefined) options.sessions.setSink((directory, event) => this.broadcast(directory, event));
    this.sessions.setEffortResolver(async (modelID) => (await this.catalog()).efforts?.[modelID]);
    this.sessions.setContextLimitRecorder((modelID, limit) => recordContextLimit(this.loadedCatalog, modelID, limit));

    const permissionStore = new PermissionStore();
    this.sessions.setPermissionStore(permissionStore);

    // --- 2.6.6 V2 stack ------------------------------------------------
    const formBridge = new FormBridge(this.sessions);
    const blobStore = new BlobStore();
    const worktrees = new WorktreeManager({
      defaultDirectory: options.defaultDirectory,
      emitV2Event: (directory, event) => this.fanoutV2(directory, event),
      // projectIDs are directory paths in this adapter (OCSession.projectID).
      resolveProject: (projectID: string) => {
        if (samePath(projectID, options.defaultDirectory)) return options.defaultDirectory;
        try {
          for (const s of this.sessions.listAll()) {
            if (samePath(s.directory, projectID) || samePath(s.projectID, projectID)) return s.directory;
          }
        } catch {
          /* listing unavailable — fall through */
        }
        return undefined;
      },
    });

    this.v2events = new V2EventTranslator({
      forms: formBridge,
      version: process.env.OCDROID_V2_VERSION?.trim() || "2.6.6",
      seq: (aggregateID) => this.durableSeq.next(aggregateID),
      releaseSeq: (aggregateID) => this.durableSeq.release(aggregateID),
      // A session created with a client-supplied id is addressed by that id in
      // REST; its translated events must use the same id (and seq aggregate).
      publicId: (sessionID) => {
        try {
          return this.sessions.getPublicId(sessionID);
        } catch {
          return undefined;
        }
      },
    });

    const capabilities = new CapabilitiesService({
      getDaemon,
      findSessionId: (dir: string) => {
        const candidates = this.sessions
          .listAll()
          .filter((s) => samePath(s.directory, dir))
          .map((s) => {
            const managed = this.sessions.get(s.id) as { droidSessionId?: string; droid?: unknown } | undefined;
            return {
              droidSessionId: managed?.droidSessionId,
              live: managed?.droid !== undefined,
              updated: s.time.updated ?? 0,
            };
          })
          .filter((c): c is { droidSessionId: string; live: boolean; updated: number } => c.live && typeof c.droidSessionId === "string");
        candidates.sort((a, b) => b.updated - a.updated);
        return candidates[0]?.droidSessionId;
      },
      emitEvent: (directory, type, data) => {
        const event: V2Envelope = {
          id: `evt_${randomUUID().replaceAll("-", "")}`,
          created: Date.now(),
          type,
          location: { directory },
          data,
        };
        this.fanoutV2(directory, event);
      },
    });

    this.sessions.setCapabilitiesNotifier((dir) => capabilities.notifyDirectoryUpdated(dir));

    this.clientMcp = new ClientMcpHub({
      version: process.env.OCDROID_V2_VERSION?.trim() || "2.6.6",
      emitStatusChanged: (directory, serverName) => {
        const event: V2Envelope = {
          id: `evt_${randomUUID().replaceAll("-", "")}`,
          created: Date.now(),
          type: "mcp.status.changed",
          location: { directory },
          data: { server: serverName },
        };
        this.fanoutV2(directory, event);
      },
    });
    this.sessions.setClientMcpBridge((binding) => this.clientMcp.registerSessionBridge(binding));

    this.ctx = createV2Context({
      defaultDirectory: options.defaultDirectory,
      // The real URL is only known after listen(); start() refreshes it.
      serverUrl: `http://${options.host}:${options.port}`,
      sessions: this.sessions,
      getCatalog: () => this.catalog(),
      emitV2Event: (directory, event) => this.fanoutV2(directory, event),
      durableSeq: this.durableSeq,
      forms: formBridge,
      blobs: blobStore,
      worktrees,
      permissions: permissionStore,
      capabilities,
    });
    const ctx = this.ctx;
    // PtyManager needs the finished context (it fans its events out through it).
    ctx.ptys = new PtyManager(ctx);
    ctx.subRouters.push(
      createBootstrapRoutes(ctx),
      createSessionRoutes(ctx),
      createInteractiveRoutes(ctx),
      (this.workspaceRoutes = createWorkspaceRoutes(ctx, { worktrees })),
      createPtyRoutes(ctx),
      createClientMcpRoutes(ctx, this.clientMcp),
    );
    ctx.upgradeHandlers.push(
      createPtyUpgradeHandler(ctx),
      createClientMcpUpgradeHandler(ctx, this.clientMcp),
    );
    this.v2Router = createV2Router(ctx);

    this.server = createServer((req, res) => void this.route(req, res));
    this.server.on("upgrade", (req, socket, head) => {
      this.upgradeSockets.add(socket);
      socket.on("close", () => this.upgradeSockets.delete(socket));
      void handleV2Upgrade(req, socket, head, this.ctx).finally(() => this.upgradeSockets.delete(socket));
    });
  }

  private catalog(): Promise<Catalog> {
    this.catalogPromise ??= (this.options.getCatalog !== undefined
      ? Promise.resolve().then(this.options.getCatalog)
      : loadCatalog(this.options.defaultDirectory)
    )
      .then((cat) => {
        this.loadedCatalog = cat;
        return cat;
      })
      .catch((err) => {
        console.error("[catalog] failed to load models from droid:", err);
        return { providers: [], defaults: {} };
      });
    return this.catalogPromise;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port, this.options.host, () => resolve());
    });
    const addr = this.server.address();
    this.actualPort = typeof addr === "object" && addr !== null ? addr.port : this.options.port;
    // The context advertises urls[] in /api/info — refresh with the real port.
    this.ctx.serverUrl = this.url;
    // Warm the model catalog via `listModels()` (no probe session created).
    void this.catalog();
  }

  get url(): string {
    const port = this.actualPort ?? this.options.port;
    return `http://${this.options.host}:${port}`;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const res of this.sseClients.keys()) res.end();
    this.sseClients.clear();
    try {
      await this.ctx.ptys.shutdownAll();
    } catch (err) {
      console.error("[pty] shutdownAll failed:", err instanceof Error ? err.message : err);
    }
    this.workspaceRoutes?.closeWatchers();
    for (const socket of [...this.upgradeSockets]) {
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
    }
    this.upgradeSockets.clear();
    await this.clientMcp.close();
    await this.sessions.disposeAll();
    await stopDaemon();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  // ---------------------------------------------------------------
  // SSE
  // ---------------------------------------------------------------

  private broadcast(_directory: string, event: OCEvent): void {
    const v1Frame = `data: ${JSON.stringify(event)}\n\n`;
    // Translate once — the translator's state machine must advance exactly
    // once per OCEvent regardless of how many subscribers are attached.
    const v2Frames = this.v2events.translate(_directory, event);
    for (const [res, sub] of this.sseClients) {
      if (res.writableEnded) continue;
      if (sub.flavor === "v2") {
        for (const frame of v2Frames) this.writeV2Frame(res, sub, _directory, frame);
      } else {
        res.write(v1Frame);
      }
    }
  }

  /** Route-direct V2 envelopes (Track A–E) fan out to the v2 subscribers only. */
  private fanoutV2 = (directory: string, event: V2Envelope): void => {
    for (const [res, sub] of this.sseClients) {
      if (sub.flavor === "v2") this.writeV2Frame(res, sub, directory, event);
    }
  };

  /**
   * Write one frame to one subscriber: the per-connection `types` filter runs
   * here (after the translator state advanced, before the write), followed by
   * the cross-source duplicate guard for dual-producers (see dedupeV2).
   */
  private writeV2Frame(res: ServerResponse, sub: SseSubscription, directory: string, frame: V2Envelope): void {
    if (sub.filter !== undefined && !sub.filter.allows(frame.type)) return;
    if (this.isDuplicateV2(directory, frame)) return;
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }

  // ---------------------------------------------------------------
  // Dual-producer duplicate guard
  // ---------------------------------------------------------------

  /**
   * Some logical events reach the V2 stream twice: the SessionManager emits an
   * OCEvent (translated by the SSE translator) AND the route that triggered the
   * action emits its own envelope through `ctx.emitV2Event` (Track A's contract,
   * asserted by its tests). Both describe one action — deliver one frame.
   *
   * Only event types with a dual producer are guarded, and the identity key is
   * type-specific so legitimate repeats (two tool calls finishing quickly, two
   * prompt turns) are never swallowed. The window only needs to cover the
   * microseconds between the two producers of one request.
   */
  private static readonly DEDUP_WINDOW_MS = 1_500;
  private readonly v2Recent = new Map<string, number>();

  private isDuplicateV2(directory: string, frame: V2Envelope): boolean {
    const key = dedupeV2Key(directory, frame);
    if (key === undefined) return false;
    const now = Date.now();
    const until = this.v2Recent.get(key);
    if (until !== undefined && until > now) return true;
    this.v2Recent.set(key, now + AdapterServer.DEDUP_WINDOW_MS);
    if (this.v2Recent.size > 256) {
      for (const [k, expiry] of this.v2Recent) {
        if (expiry <= now) this.v2Recent.delete(k);
      }
    }
    return false;
  }

  private handleSSE(req: IncomingMessage, res: ServerResponse, flavor: "v1" | "v2", url: URL): void {
    // V2 subscribers authenticate like every other /api/* route.
    if (flavor === "v2" && !this.ctx.auth.requireBasic(req, res)) return;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    const filter = flavor === "v2" ? V2EventTypeFilter.fromURL(url) : undefined;
    this.sseClients.set(res, { flavor, filter });
    // OpenChamber's SSE proxy aborts an upstream that is silent for 20s, so
    // mirror real opencode's `: heartbeat` comment keepalive.
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": heartbeat\n\n");
    }, 10_000);
    heartbeat.unref?.();
    res.on("close", () => {
      clearInterval(heartbeat);
      this.sseClients.delete(res);
    });
    // OpenCode emits server.connected on subscribe; OpenChamber waits for it.
    // The 2.6.6 first frame must carry a fresh `data.stream` UUID.
    const connected =
      flavor === "v2"
        ? createServerConnectedEvent(this.options.defaultDirectory)
        : { type: "server.connected", properties: {} };
    res.write(`data: ${JSON.stringify(connected)}\n\n`);
  }

  // ---------------------------------------------------------------
  // Router
  // ---------------------------------------------------------------

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (process.env.OCDROID_DEBUG) {
      const started = Date.now();
      debugLog(`[http] ${new Date().toISOString()} ${req.method} ${req.url} dir=${String(req.headers["x-opencode-directory"] ?? "-")}`);
      res.on("finish", () => debugLog(`[http]   -> ${res.statusCode} ${req.method} ${req.url} ${Date.now() - started}ms${(res as { ocCount?: number }).ocCount !== undefined ? ` items=${(res as { ocCount?: number }).ocCount}` : ""}`));
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, x-opencode-directory, x-opencode-ticket, X-OpenCode-Capabilities",
    );
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    try {
      await this.handle(req, res);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.json(res, 500, { name: "UnknownError", data: { message } });
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    const directory =
      url.searchParams.get("directory") ??
      url.searchParams.get("location[directory]") ??
      url.searchParams.get("location") ??
      req.headers["x-opencode-directory"] as string | undefined ??
      this.options.defaultDirectory;

    // SSE stream (v2 clients subscribe at /api/event; v1 at /event)
    if (method === "GET" && (path === "/event" || path === "/global/event")) {
      this.handleSSE(req, res, "v1", url);
      return;
    }
    if (method === "GET" && (path === "/api/event" || path === "/api/event/")) {
      this.handleSSE(req, res, "v2", url);
      return;
    }

    // --- OpenCode 2.6.6 API surface (Rune Desktop / src/v2 dispatcher) ---
    if (path === "/api" || path.startsWith("/api/")) {
      await this.v2Router.handle(req, res, url, path, method, directory);
      return;
    }

    if (method === "GET" && path === "/global/health") {
      this.json(res, 200, OPENCODE_COMPAT_VERSION === null
        ? { healthy: true }
        : { healthy: true, version: OPENCODE_COMPAT_VERSION });
      return;
    }

    // There is no opencode install behind this endpoint to upgrade: the adapter
    // speaks the OpenCode API itself. Answer instead of 404 so a direct upgrade
    // call gets a clear reason rather than a bare HTTP status.
    if ((method === "POST" || method === "GET") && path === "/global/upgrade") {
      this.json(res, 409, {
        success: false,
        error: "This endpoint is served by the Droid adapter (openchamber-droid-connector), not a real opencode install — there is nothing to upgrade.",
      });
      return;
    }

    // --- sessions ---
    if (path === "/session" && method === "POST") {
      const body = (await this.body(req)) as { parentID?: string; title?: string };
      this.json(res, 200, await this.sessions.create(directory, body.title, body.parentID));
      return;
    }
    if (path === "/session" && method === "GET") {
      const dir = url.searchParams.get("directory") ?? undefined;
      let sessions = this.sessions.list(dir);
      sessions = applyArchivedFilter(sessions, url.searchParams.get("archived"));
      this.json(res, 200, sessions);
      return;
    }
    if (path === "/session/status" && method === "GET") {
      this.json(res, 200, this.sessions.statuses());
      return;
    }

    const sessionMatch = path.match(/^\/session\/([^/]+)(\/.*)?$/);
    if (sessionMatch) {
      const [, sessionId, sub] = sessionMatch;
      if (!this.sessions.get(sessionId!)) {
        this.json(res, 404, { name: "NotFoundError", data: { message: `session not found: ${sessionId}` } });
        return;
      }
      switch (`${method} ${sub ?? ""}`) {
        case "GET ":
          this.json(res, 200, this.sessions.get(sessionId!)!.info);
          return;
        case "PATCH ": {
          const body = (await this.body(req)) as { title?: string; time?: { archived?: number | null }; metadata?: unknown };
          this.json(
            res,
            200,
            await this.sessions.update(sessionId!, {
              title: body.title,
              archived: archivedFromBody(body.time),
              metadata: metadataFromBody(body.metadata),
            }),
          );
          return;
        }
        case "DELETE ":
          this.json(res, 200, await this.sessions.remove(sessionId!));
          return;
        case "GET /message":
          this.json(res, 200, this.sessions.messages(sessionId!));
          return;
        case "POST /prompt_async": {
          const body = (await this.body(req)) as OCPromptBody;
          const text = (body.parts ?? [])
            .filter((p) => p.type === "text" && typeof p.text === "string")
            .map((p) => p.text!)
            .join("\n");
          void this.sessions.prompt(sessionId!, text, body.model, body.noReply, body.messageID, body.variant, attachmentsOf(body.parts), body.agent).catch(() => undefined);
          res.writeHead(204).end();
          return;
        }
        case "POST /message": {
          const body = (await this.body(req)) as OCPromptBody;
          const text = (body.parts ?? [])
            .filter((p) => p.type === "text" && typeof p.text === "string")
            .map((p) => p.text!)
            .join("\n");
          await this.sessions.prompt(sessionId!, text, body.model, body.noReply, body.messageID, body.variant, attachmentsOf(body.parts), body.agent);
          await this.sessions.waitForTurn(sessionId!);
          const msgs = this.sessions.messages(sessionId!) ?? [];
          this.json(res, 200, [...msgs].reverse().find((m) => m.info.role === "assistant") ?? null);
          return;
        }
        case "GET /todo":
          this.json(res, 200, this.sessions.todos(sessionId!) ?? []);
          return;
        case "POST /abort":
          this.json(res, 200, await this.sessions.abort(sessionId!));
          return;
        case "POST /fork": {
          const body = (await this.body(req)) as { messageID?: unknown } | undefined;
          const messageID = typeof body?.messageID === "string" && body.messageID !== "" ? body.messageID : undefined;
          try {
            this.json(res, 200, await this.sessions.fork(sessionId!, messageID));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(`[fork] session ${sessionId} failed:`, message);
            const missing = message.startsWith("unknown message:");
            this.json(res, missing ? 404 : 500, { name: missing ? "NotFoundError" : "UnknownError", data: { message } });
          }
          return;
        }
        case "POST /summarize": {
          const body = (await this.body(req)) as { providerID?: string; modelID?: string } | undefined;
          const ref = modelRefFromBody(body);
          try {
            await this.sessions.compact(sessionId!, ref);
            this.json(res, 200, true);
          } catch (err) {
            this.compactFailed(res, sessionId!, err);
          }
          return;
        }
        case "POST /revert":
        case "POST /unrevert": {
          this.json(res, 501, {
            name: "NotImplemented",
            error: REVERT_UNSUPPORTED_MESSAGE,
            data: { message: REVERT_UNSUPPORTED_MESSAGE },
          });
          return;
        }
        default:
          this.json(res, 501, { name: "NotImplemented", data: { message: `${method} ${path} not implemented (M1)` } });
          return;
      }
    }

    // --- project / config ---
    if (path === "/project/current" && method === "GET") {
      this.json(res, 200, { id: directory, worktree: directory, time: { created: Date.now() } });
      return;
    }
    if (path === "/project" && method === "GET") {
      this.json(res, 200, [{ id: directory, worktree: directory, time: { created: Date.now() } }]);
      return;
    }
    if ((path === "/config" || path === "/global/config") && method === "GET") {
      this.json(res, 200, {});
      return;
    }

    // --- model catalog (from droid) ---
    if (path === "/provider" && method === "GET") {
      const cat = await this.catalog();
      this.json(res, 200, { all: cat.providers, default: cat.defaults, connected: cat.providers.map((p) => p.id) });
      return;
    }
    if (path === "/config/providers" && method === "GET") {
      const cat = await this.catalog();
      this.json(res, 200, { providers: cat.providers, default: cat.defaults });
      return;
    }

    // --- bootstrap probes OpenChamber expects to exist ---
    if (path === "/experimental/session" && method === "GET") {
      // OpenChamber page-loads the sidebar through this route (not /session) with
      // ?directory=…&archived=…&roots=…&limit=…. Honor directory/roots/archived:
      // ignoring them left the sidebar with only live sessions, so restored
      // history never appeared after a restart.
      const directoryParam =
        url.searchParams.get("directory") ?? (req.headers["x-opencode-directory"] as string | undefined);
      const rootsOnly = url.searchParams.get("roots") === "true";
      let sessions =
        directoryParam !== undefined && directoryParam !== ""
          ? this.sessions.list(directoryParam)
          : this.sessions.listAll();
      if (rootsOnly) sessions = sessions.filter((s) => s.parentID === undefined);
      // OpenCode semantics for this route: archived=true *includes* archived
      // sessions (the client narrows to the archived ones itself), and
      // archived=false excludes them. OpenChamber's startup load is the global
      // (no directory) archived=true request; filtering to archived-only there
      // left every non-active project empty until a session was created in it.
      if (url.searchParams.get("archived") === "false") {
        sessions = sessions.filter((s) => s.time.archived === undefined);
      }
      this.json(res, 200, sessions);
      return;
    }
    if (path === "/question" && method === "GET") {
      this.json(res, 200, this.sessions.pendingQuestions());
      return;
    }
    const questionAnswer = path.match(/^\/question\/([^/]+)\/(reply|reject)$/);
    if (questionAnswer && method === "POST") {
      const requestId = decodeURIComponent(questionAnswer[1]!);
      if (questionAnswer[2] === "reject") {
        this.json(res, 200, this.sessions.rejectQuestion(requestId));
        return;
      }
      const body = (await this.body(req)) as { answers?: unknown } | undefined;
      const answers = Array.isArray(body?.answers)
        ? (body.answers as unknown[]).map((a) => (Array.isArray(a) ? a.map((x) => String(x)) : []))
        : [];
      this.json(res, 200, this.sessions.replyQuestion(requestId, answers));
      return;
    }
    if (path === "/permission" && method === "GET") {
      this.json(res, 200, this.sessions.pendingPermissions());
      return;
    }
    const permissionReply = path.match(/^\/permission\/([^/]+)\/reply$/);
    if (permissionReply && method === "POST") {
      const body = (await this.body(req)) as { reply?: string };
      const reply = body.reply === "always" || body.reply === "reject" ? body.reply : "once";
      this.json(res, 200, this.sessions.replyPermission(decodeURIComponent(permissionReply[1]!), reply));
      return;
    }
    if (path === "/lsp" && method === "GET") {
      this.json(res, 200, []);
      return;
    }
    if (path === "/formatter" && method === "GET") {
      this.json(res, 200, []);
      return;
    }
    if (path === "/mcp" && method === "GET") {
      this.json(res, 200, {});
      return;
    }
    if (path === "/command" && method === "GET") {
      this.json(res, 200, []);
      return;
    }
    if (path === "/path" && method === "GET") {
      this.json(res, 200, { home: homedir(), state: "", config: "", worktree: directory, directory });
      return;
    }
    if (path === "/vcs" && method === "GET") {
      execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: directory, timeout: 3000 }, (err, stdout) => {
        const branch = err ? undefined : stdout.trim() || undefined;
        this.json(res, 200, branch === undefined ? {} : { branch });
      });
      return;
    }
    if (path === "/agent" && method === "GET") {
      // Droid has one agent; publish OpenChamber's conventional `build` primary
      // agent next to Droid so the picker — and its default resolution,
      // which looks for `build` — has a real option. Both names run the same
      // Droid agent (see getExposedAgentNames).
      this.json(res, 200, getExposedAgentNames().map((name) => ({
        name,
        description: agentDescription(name),
        mode: "primary",
        hidden: false,
        options: {},
      })));
      return;
    }

    this.json(res, 404, { name: "NotFoundError", data: { message: `no route: ${method} ${path}` } });
  }

  private compactFailed(res: ServerResponse, sessionId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[compact] session ${sessionId} failed:`, message);
    const busy = message === "session is busy";
    this.json(res, busy ? 400 : 500, { name: busy ? "BadRequest" : "UnknownError", data: { message } });
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    if (Array.isArray(body)) (res as { ocCount?: number }).ocCount = body.length;
    res.writeHead(status, { "Content-Type": "application/json" }).end(payload);
  }

  private body(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (chunks.length === 0) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
      req.on("error", reject);
    });
  }
}

// ---------------------------------------------------------------------
// Duplicate-guard key extraction
// ---------------------------------------------------------------------

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function stableJson(value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value !== "object") return String(value);
  const record = value as Json;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`).join(",")}}`;
}

/**
 * Identity key for one logical event across its dual producers, or undefined
 * when the event type has no dual producer (never deduplicated).
 */
function dedupeV2Key(directory: string, frame: V2Envelope): string | undefined {
  if (frame.durable === undefined) return undefined; // only durable frames have dual producers
  const data = frame.data;
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
  switch (frame.type) {
    case "session.created":
    case "session.deleted":
    case "session.archived":
    case "session.unarchived":
      return `${frame.type}\u241f${sessionID}`;
    case "session.renamed":
      return `${frame.type}\u241f${sessionID}\u241f${typeof data.title === "string" ? data.title : ""}`;
    case "session.metadata.updated":
      return `${frame.type}\u241f${sessionID}\u241f${stableJson(data.metadata)}`;
    case "session.model.selected": {
      const model = asRecord(data.model);
      return `${frame.type}\u241f${sessionID}\u241f${typeof model.id === "string" ? model.id : ""}`;
    }
    case "session.agent.selected":
      return `${frame.type}\u241f${sessionID}\u241f${typeof data.agent === "string" ? data.agent : ""}`;
    case "session.forked":
      return `${frame.type}\u241f${sessionID}\u241f${typeof data.parentID === "string" ? data.parentID : ""}`;
    case "session.compaction.started":
    case "session.compaction.ended":
    case "session.compaction.failed":
      return `${frame.type}\u241f${sessionID}`;
    case "session.viewed":
      return `${frame.type}\u241f${sessionID}`;
    default:
      return undefined;
  }
}

/** Path equality for project resolution (resolves relative forms). */
function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const ra = resolve(a);
    const rb = resolve(b);
    return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    return false;
  }
}
