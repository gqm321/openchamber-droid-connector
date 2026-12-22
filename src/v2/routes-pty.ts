/**
 * REST routes for the PTY surface (Track E).
 *
 *   /api/experimental/session/{sessionID}/terminal          GET list / POST create
 *   /api/experimental/session/{sessionID}/terminal/read     GET tail read
 *   /api/experimental/persistent-pty/{ptyID}                GET / PUT / DELETE
 *   /api/experimental/persistent-pty/{ptyID}/snapshot       GET
 *   /api/experimental/persistent-pty/{ptyID}/connect-token  POST (single-use WS ticket)
 *   /api/experimental/persistent-pty/handoff | shutdown     POST
 *   /api/pty*                                               same manager, plain `Pty` shape
 *
 * Response bodies validate against the OpenAPI 2.6.6 component schemas
 * (`PersistentPty.Info`, `PersistentPty.Snapshot`, `PersistentPty.ReadResult`,
 * `Pty`, `PtyTicket.ConnectToken`) — contract tests assert this, so field
 * sets are exact: no extra properties, `exitCode` only once exited.
 *
 * `POST .../connect-token` refuses requests without the
 * `x-opencode-ticket: 1` marker header (403, API-CONTRACT §5.1) and mints a
 * 60 s single-use ticket scoped to the ptyID for the §5.2 WS handshake.
 *
 * Exported factories (signatures reported for Phase 2 wiring):
 *
 *   createPtyRoutes(ctx: V2Context): V2SubRouter
 *   createPtyUpgradeHandler(ctx: V2Context): V2UpgradeHandler   // in pty-ws.ts
 */

import { asPtyManager, PtySpawnError } from "./pty-manager.js";
import {
  V2_ERROR_TAGS,
  type V2Context,
  type V2PtyCreateInput,
  type V2SubRouter,
} from "./types.js";

/** TTL of the single-use connect tickets (§5.1: `expires_in: 60`). */
const CONNECT_TOKEN_TTL_SEC = 60;

export function createPtyRoutes(ctx: V2Context): V2SubRouter {
  return (req, res, url, path, method, directory): boolean => {
    const manager = asPtyManager(ctx.ptys);
    if (manager === undefined) {
      ctx.sendError(res, 503, V2_ERROR_TAGS.unknown, "PTY subsystem not initialised");
      return true;
    }

    // ------------------------------------------------------------- session terminal
    let m = /^\/api\/experimental\/session\/([^/]+)\/terminal\/read$/.exec(path);
    if (m !== null) {
      if (method !== "GET") return notAllowed(ctx, res, method);
      const sessionID = decodeURIComponent(m[1]!);
      const linesParam = Number(url.searchParams.get("lines") ?? "");
      const lines = Number.isFinite(linesParam) && linesParam > 0 ? Math.min(Math.floor(linesParam), 65535) : 24;
      const result = manager.readLines(sessionID, lines);
      if (result === null) {
        ctx.sendJson(res, 200, { data: null });
        return true;
      }
      const info = manager.listForSession(sessionID)[0];
      ctx.sendJson(res, 200, {
        data: {
          ptyID: info?.id ?? "",
          title: info?.title ?? "",
          cwd: info?.cwd ?? "",
          foregroundProcess: info?.foregroundProcess ?? null,
          screen: {
            text: result.text,
            cols: info?.size.cols ?? 80,
            rows: info?.size.rows ?? 24,
            cursor: result.cursor,
          },
        },
      });
      return true;
    }

    m = /^\/api\/experimental\/session\/([^/]+)\/terminal$/.exec(path);
    if (m !== null) {
      const sessionID = decodeURIComponent(m[1]!);
      if (method === "GET") {
        ctx.sendJson(res, 200, { data: manager.listForSession(sessionID) });
        return true;
      }
      if (method === "POST") {
        void handleCreatePersistent(ctx, res, req, sessionID, directory);
        return true;
      }
      return notAllowed(ctx, res, method);
    }

    // ------------------------------------------------- persistent-pty fixed paths
    m = /^\/api\/experimental\/persistent-pty\/(handoff|shutdown)$/.exec(path);
    if (m !== null) {
      if (method !== "POST") return notAllowed(ctx, res, method);
      if (m[1] === "handoff") {
        // In-process PTY management — no cross-daemon handoff to offer.
        ctx.sendJson(res, 200, { handoff: null });
      } else {
        void manager.shutdownAll().then(() => ctx.sendEmpty(res, 204));
      }
      return true;
    }

    // --------------------------------------------------- /api/pty fixed paths
    m = /^\/api\/pty\/([^/]+)\/connect-token$/.exec(path);
    if (m !== null) {
      if (method !== "POST") return notAllowed(ctx, res, method);
      if (!requireTicketMarker(ctx, res, req)) return true;
      const ptyID = decodeURIComponent(m[1]!);
      if (manager.get(ptyID) === undefined) return sendPtyNotFound(ctx, res, ptyID);
      ctx.sendJson(res, 200, {
        location: { directory },
        data: { ticket: ctx.tickets.issue(ptyID, CONNECT_TOKEN_TTL_SEC), expires_in: CONNECT_TOKEN_TTL_SEC },
      });
      return true;
    }

    m = /^\/api\/pty\/([^/]+)\/connect$/.exec(path);
    if (m !== null) {
      if (method !== "GET") return notAllowed(ctx, res, method);
      // WebSocket upgrades never reach the HTTP handler; a plain GET answers
      // the OpenAPI-declared boolean (existence probe).
      const ptyID = decodeURIComponent(m[1]!);
      ctx.sendJson(res, 200, manager.get(ptyID) !== undefined);
      return true;
    }

    m = /^\/api\/pty\/([^/]+)$/.exec(path);
    if (m !== null) {
      const ptyID = decodeURIComponent(m[1]!);
      if (method === "GET") {
        const info = manager.getPlain(ptyID);
        if (info === undefined) return sendPtyNotFound(ctx, res, ptyID);
        ctx.sendJson(res, 200, { location: { directory }, data: info });
        return true;
      }
      if (method === "PUT") {
        void handlePlainUpdate(ctx, res, req, ptyID, directory);
        return true;
      }
      if (method === "DELETE") {
        if (manager.get(ptyID) === undefined) return sendPtyNotFound(ctx, res, ptyID);
        void manager.kill(ptyID).then(() => ctx.sendEmpty(res, 204));
        return true;
      }
      return notAllowed(ctx, res, method);
    }

    if (path === "/api/pty" || path === "/api/pty/") {
      if (method === "GET") {
        ctx.sendJson(res, 200, { location: { directory }, data: manager.listAll() });
        return true;
      }
      if (method === "POST") {
        void handlePlainCreate(ctx, res, req, directory);
        return true;
      }
      return notAllowed(ctx, res, method);
    }

    // ------------------------------------------------ persistent-pty/{ptyID}/*
    m = /^\/api\/experimental\/persistent-pty\/([^/]+)\/snapshot$/.exec(path);
    if (m !== null) {
      if (method !== "GET") return notAllowed(ctx, res, method);
      const ptyID = decodeURIComponent(m[1]!);
      const snapshot = manager.snapshot(ptyID);
      if (snapshot === undefined) return sendPtyNotFound(ctx, res, ptyID);
      ctx.sendJson(res, 200, { data: snapshot });
      return true;
    }

    m = /^\/api\/experimental\/persistent-pty\/([^/]+)\/connect-token$/.exec(path);
    if (m !== null) {
      if (method !== "POST") return notAllowed(ctx, res, method);
      if (!requireTicketMarker(ctx, res, req)) return true;
      const ptyID = decodeURIComponent(m[1]!);
      if (manager.get(ptyID) === undefined) return sendPtyNotFound(ctx, res, ptyID);
      ctx.sendJson(res, 200, {
        data: { ticket: ctx.tickets.issue(ptyID, CONNECT_TOKEN_TTL_SEC), expires_in: CONNECT_TOKEN_TTL_SEC },
      });
      return true;
    }

    m = /^\/api\/experimental\/persistent-pty\/([^/]+)$/.exec(path);
    if (m !== null) {
      const ptyID = decodeURIComponent(m[1]!);
      if (method === "GET") {
        const info = manager.get(ptyID);
        if (info === undefined) return sendPtyNotFound(ctx, res, ptyID);
        ctx.sendJson(res, 200, { data: info });
        return true;
      }
      if (method === "PUT") {
        void handlePersistentUpdate(ctx, res, req, ptyID);
        return true;
      }
      if (method === "DELETE") {
        if (manager.get(ptyID) === undefined) return sendPtyNotFound(ctx, res, ptyID);
        void manager.kill(ptyID).then(() => ctx.sendEmpty(res, 204));
        return true;
      }
      return notAllowed(ctx, res, method);
    }

    // Not a PTY path — another sub-router may claim it.
    return false;
  };
}

// ---------------------------------------------------------------------
// request handlers (async bodies)
// ---------------------------------------------------------------------

async function handleCreatePersistent(
  ctx: V2Context,
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  sessionID: string,
  directory: string,
): Promise<void> {
  let body: unknown;
  try {
    body = await ctx.readJsonBody(req);
  } catch {
    ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "request body must be valid JSON");
    return;
  }
  const parsed = parseCreateInput(body, true);
  if (!parsed.ok) {
    ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, parsed.message);
    return;
  }
  const input = parsed.value;
  const manager = asPtyManager(ctx.ptys);
  if (manager === undefined) {
    ctx.sendError(res, 503, V2_ERROR_TAGS.unknown, "PTY subsystem not initialised");
    return;
  }
  const sessionCwd = ctx.sessions.get(sessionID)?.info.directory;
  const createInput: V2PtyCreateInput = {
    sessionID,
    args: input.args,
    cwd: input.cwd ?? sessionCwd ?? directory,
    title: input.title,
    env: input.env,
    ...(input.command !== undefined ? { command: input.command } : {}),
    ...(input.size !== undefined ? { size: input.size } : {}),
  };
  try {
    const info = manager.create(createInput);
    ctx.sendJson(res, 200, { data: info });
  } catch (err) {
    const message = err instanceof PtySpawnError ? err.message : "failed to spawn terminal process";
    ctx.sendJson(res, 503, { _tag: "ServiceUnavailableError", message });
  }
}

async function handlePlainCreate(
  ctx: V2Context,
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  directory: string,
): Promise<void> {
  let body: unknown;
  try {
    body = await ctx.readJsonBody(req);
  } catch {
    ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "request body must be valid JSON");
    return;
  }
  const parsed = parseCreateInput(body, false);
  if (!parsed.ok) {
    ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, parsed.message);
    return;
  }
  const input = parsed.value;
  const manager = asPtyManager(ctx.ptys);
  if (manager === undefined) {
    ctx.sendError(res, 503, V2_ERROR_TAGS.unknown, "PTY subsystem not initialised");
    return;
  }
  try {
    const info = manager.create({
      sessionID: `ses_local_${Math.random().toString(16).slice(2, 10)}`,
      args: input.args,
      cwd: input.cwd ?? directory,
      title: input.title,
      env: input.env,
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.size !== undefined ? { size: input.size } : {}),
    });
    const plain = manager.getPlain(info.id);
    ctx.sendJson(res, 200, { location: { directory }, data: plain ?? info });
  } catch (err) {
    const message = err instanceof PtySpawnError ? err.message : "failed to spawn terminal process";
    ctx.sendJson(res, 503, { _tag: "ServiceUnavailableError", message });
  }
}

async function handlePersistentUpdate(
  ctx: V2Context,
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  ptyID: string,
): Promise<void> {
  const manager = asPtyManager(ctx.ptys);
  if (manager === undefined) {
    ctx.sendError(res, 503, V2_ERROR_TAGS.unknown, "PTY subsystem not initialised");
    return;
  }
  let body: unknown;
  try {
    body = await ctx.readJsonBody(req);
  } catch {
    ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "request body must be valid JSON");
    return;
  }
  const parsed = parseUpdateInput(body, true);
  if (!parsed.ok) {
    ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, parsed.message);
    return;
  }
  const updated = manager.update(ptyID, parsed.value);
  if (updated === undefined) {
    sendPtyNotFound(ctx, res, ptyID);
    return;
  }
  ctx.sendJson(res, 200, { data: updated });
}

async function handlePlainUpdate(
  ctx: V2Context,
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  ptyID: string,
  directory: string,
): Promise<void> {
  const manager = asPtyManager(ctx.ptys);
  if (manager === undefined) {
    ctx.sendError(res, 503, V2_ERROR_TAGS.unknown, "PTY subsystem not initialised");
    return;
  }
  let body: unknown;
  try {
    body = await ctx.readJsonBody(req);
  } catch {
    ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "request body must be valid JSON");
    return;
  }
  const parsed = parseUpdateInput(body, false);
  if (!parsed.ok) {
    ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, parsed.message);
    return;
  }
  if (manager.get(ptyID) === undefined) {
    sendPtyNotFound(ctx, res, ptyID);
    return;
  }
  if (parsed.value.size !== undefined) manager.update(ptyID, { size: parsed.value.size });
  if (parsed.value.title !== undefined && parsed.value.title !== null) manager.setTitle(ptyID, parsed.value.title);
  const plain = manager.getPlain(ptyID);
  if (plain === undefined) {
    sendPtyNotFound(ctx, res, ptyID);
    return;
  }
  ctx.sendJson(res, 200, { location: { directory }, data: plain });
}

// ---------------------------------------------------------------------
// body parsing (strict, mirrors the OpenAPI request schemas)
// ---------------------------------------------------------------------

type ParseOk<T> = { ok: true; value: T };
type ParseFail = { ok: false; message: string };

interface ParsedCreate {
  command?: string;
  args: string[];
  cwd?: string;
  title: string;
  env: Record<string, string>;
  size?: { cols: number; rows: number };
}

function parseCreateInput(raw: unknown, requireAll: boolean): ParseOk<ParsedCreate> | ParseFail {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "request body must be a JSON object" };
  }
  const body = raw as Record<string, unknown>;
  const allowed = new Set(["command", "args", "cwd", "title", "env", "size"]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) return { ok: false, message: `unexpected request field "${key}"` };
  }
  const args = body.args ?? [];
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
    return { ok: false, message: '"args" must be an array of strings' };
  }
  const envRaw = body.env ?? {};
  if (typeof envRaw !== "object" || envRaw === null || Array.isArray(envRaw)) {
    return { ok: false, message: '"env" must be an object of strings' };
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(envRaw as Record<string, unknown>)) {
    if (typeof v !== "string") return { ok: false, message: `"env.${k}" must be a string` };
    env[k] = v;
  }
  const title = body.title;
  if (title !== undefined && typeof title !== "string") {
    return { ok: false, message: '"title" must be a string' };
  }
  if (requireAll && (title === undefined || title === "")) {
    return { ok: false, message: '"title" is required' };
  }
  if (body.command !== undefined && typeof body.command !== "string") {
    return { ok: false, message: '"command" must be a string' };
  }
  if (body.cwd !== undefined && typeof body.cwd !== "string") {
    return { ok: false, message: '"cwd" must be a string' };
  }
  let size: { cols: number; rows: number } | undefined;
  if (body.size !== undefined) {
    const s = body.size;
    if (typeof s !== "object" || s === null) return { ok: false, message: '"size" must be an object' };
    const cols = (s as Record<string, unknown>).cols;
    const rows = (s as Record<string, unknown>).rows;
    if (typeof cols !== "number" || typeof rows !== "number" || cols <= 0 || rows <= 0 || !Number.isInteger(cols) || !Number.isInteger(rows)) {
      return { ok: false, message: '"size" must contain positive integer "cols" and "rows"' };
    }
    size = { cols, rows };
  }
  return {
    ok: true,
    value: {
      args: args as string[],
      env,
      title: typeof title === "string" && title !== "" ? title : "terminal",
      ...(typeof body.command === "string" && body.command !== "" ? { command: body.command } : {}),
      ...(typeof body.cwd === "string" && body.cwd !== "" ? { cwd: body.cwd } : {}),
      ...(size !== undefined ? { size } : {}),
    },
  };
}

interface ParsedUpdate {
  attachmentID?: string;
  size?: { cols: number; rows: number };
  title?: string | null;
}

function parseUpdateInput(raw: unknown, allowAttachment: boolean): ParseOk<ParsedUpdate> | ParseFail {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "request body must be a JSON object" };
  }
  const body = raw as Record<string, unknown>;
  const allowed = new Set(allowAttachment ? ["attachmentID", "size", "title"] : ["size", "title"]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) return { ok: false, message: `unexpected request field "${key}"` };
  }
  const out: ParsedUpdate = {};
  if (body.attachmentID !== undefined) {
    if (typeof body.attachmentID !== "string") return { ok: false, message: '"attachmentID" must be a string' };
    out.attachmentID = body.attachmentID;
  }
  if (body.title !== undefined) {
    if (body.title !== null && typeof body.title !== "string") {
      return { ok: false, message: '"title" must be a string or null' };
    }
    out.title = body.title as string | null;
  }
  if (body.size !== undefined) {
    const s = body.size;
    if (typeof s !== "object" || s === null) return { ok: false, message: '"size" must be an object' };
    const cols = (s as Record<string, unknown>).cols;
    const rows = (s as Record<string, unknown>).rows;
    if (typeof cols !== "number" || typeof rows !== "number" || cols <= 0 || rows <= 0 || !Number.isInteger(cols) || !Number.isInteger(rows)) {
      return { ok: false, message: '"size" must contain positive integer "cols" and "rows"' };
    }
    out.size = { cols, rows };
  }
  return { ok: true, value: out };
}

// ---------------------------------------------------------------------
// response helpers
// ---------------------------------------------------------------------

/** `{"_tag":"PtyNotFoundError","ptyID","message"}` — the OpenAPI 404 shape. */
function sendPtyNotFound(ctx: V2Context, res: import("node:http").ServerResponse, ptyID: string): boolean {
  ctx.sendJson(res, 404, { _tag: "PtyNotFoundError", ptyID, message: `pty ${ptyID} not found` });
  return true;
}

function notAllowed(ctx: V2Context, res: import("node:http").ServerResponse, method: string): boolean {
  ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `no route: ${method} (unsupported method for this PTY endpoint)`);
  return true;
}

/** `x-opencode-ticket: 1` marker guard (API-CONTRACT §5.1). */
function requireTicketMarker(ctx: V2Context, res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): boolean {
  if (req.headers["x-opencode-ticket"] === "1") return true;
  ctx.sendError(res, 403, V2_ERROR_TAGS.forbidden, "x-opencode-ticket: 1 header is required for connect-token requests");
  return false;
}
