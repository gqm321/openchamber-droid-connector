/**
 * Interactive routes of the 2.6.6 surface (API-CONTRACT §3): permissions,
 * forms (AskUser / plan approval) and experimental blobs.
 *
 * `createInteractiveRoutes(ctx)` returns a `V2SubRouter` for the Phase 2
 * assembly (`ctx.subRouters.push(...)`); in Phase 1 tests it is mounted on a
 * plain HTTP server through `createV2Router`. It claims only its own
 * subtrees — `/api/permission*`, `/api/form`, `/api/session/:id/permission*`,
 * `/api/session/:id/form*`, `/api/experimental/blob*` — and returns `false`
 * for everything else so the other Track routers take them.
 *
 * Status codes and error envelopes follow the OpenAPI document exactly,
 * including the tagged single-resource errors (`PermissionNotFoundError`
 * with `requestID`, `FormNotFoundError` with `id`, `BlobNotFoundError` with
 * `blobID`, `SessionNotFoundError` with `sessionID`,
 * `FormInvalidAnswerError` with `id`).
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { OCPermissionRequest } from "../types.js";
import { BlobError, MAX_BLOB_BYTES, type BlobStore } from "./blobs.js";
import { FormBridge, type ReplyResult } from "./forms.js";
import type { V2Context, V2Envelope, V2FormAnswer, V2FormInfo, V2PermissionRequest, V2SubRouter } from "./types.js";

const MAX_LIST_BLOBS = 200;

// ---------------------------------------------------------------------
// mapping helpers
// ---------------------------------------------------------------------

/** `OCPermissionRequest` → strict 2.6.6 `Permission.Request`. */
export function toV2PermissionRequest(p: OCPermissionRequest): V2PermissionRequest {
  const metadata = p.metadata ?? {};
  return {
    id: p.id,
    sessionID: p.sessionID,
    action: p.permission,
    resources: p.patterns,
    ...(p.always.length > 0 ? { save: p.always } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(p.tool !== undefined ? { source: { type: "tool" as const, messageID: p.tool.messageID, id: p.tool.callID } } : {}),
  };
}

const DECISIONS = new Set(["once", "always", "reject"]);

function isDecision(value: unknown): value is "once" | "always" | "reject" {
  return typeof value === "string" && DECISIONS.has(value);
}

/** Tagged single-resource error bodies (OpenAPI `*ErrorEncoded` schemas). */
function sendTagged(ctx: V2Context, res: ServerResponse, status: number, tag: string, message: string, extra: Record<string, string>): void {
  ctx.sendJson(res, status, { _tag: tag, ...extra, message });
}

function sessionNotFound(ctx: V2Context, res: ServerResponse, sessionID: string): void {
  sendTagged(ctx, res, 404, "SessionNotFoundError", `session not found: ${sessionID}`, { sessionID });
}

function formNotFound(ctx: V2Context, res: ServerResponse, formID: string): void {
  sendTagged(ctx, res, 404, "FormNotFoundError", `form not found: ${formID}`, { id: formID });
}

function permissionNotFound(ctx: V2Context, res: ServerResponse, requestID: string): void {
  sendTagged(ctx, res, 404, "PermissionNotFoundError", `permission request not found: ${requestID}`, { requestID });
}

function blobNotFound(ctx: V2Context, res: ServerResponse, blobID: string): void {
  sendTagged(ctx, res, 404, "BlobNotFoundError", `blob not found: ${blobID}`, { blobID });
}

/** `undefined` only for malformed JSON; `{}` for an empty body. */
async function readJson(ctx: V2Context, req: IncomingMessage): Promise<unknown> {
  try {
    return await ctx.readJsonBody(req);
  } catch {
    return undefined;
  }
}

function listKey(b: { time: { created: number }; id: string }): string {
  return `${String(b.time.created).padStart(16, "0")}:${b.id}`;
}

/** Fan a form lifecycle event out to the /api/event subscribers (best effort). */
function emitFormEvent(ctx: V2Context, directory: string, type: string, data: Record<string, unknown>): void {
  if (typeof ctx.emitV2Event !== "function") return;
  const envelope = {
    id: `evt_${randomUUID().replaceAll("-", "")}`,
    created: Date.now(),
    type,
    location: { directory },
    data,
  };
  try {
    ctx.emitV2Event(directory, envelope as V2Envelope);
  } catch {
    /* SSE fanout must never break the HTTP response */
  }
}

// ---------------------------------------------------------------------
// API-created permission requests (POST /api/session/:id/permission)
// ---------------------------------------------------------------------

/** Client-created asks, kept until replied; separate from Droid's pendings. */
export class ApiPermissionRegistry {
  private byId = new Map<string, V2PermissionRequest>();

  create(sessionID: string, body: { id?: unknown; action?: unknown; resources?: unknown; save?: unknown; metadata?: unknown }): V2PermissionRequest | undefined {
    if (typeof body.action !== "string" || body.action === "") return undefined;
    if (!Array.isArray(body.resources) || body.resources.some((r) => typeof r !== "string")) return undefined;
    const id = typeof body.id === "string" && body.id !== "" ? body.id : `per_${randomUUID().replaceAll("-", "")}`;
    const req: V2PermissionRequest = {
      id,
      sessionID,
      action: body.action,
      resources: body.resources as string[],
      ...(Array.isArray(body.save) ? { save: body.save as string[] } : {}),
      ...(body.metadata !== undefined && body.metadata !== null && typeof body.metadata === "object"
        ? { metadata: body.metadata as Record<string, unknown> }
        : {}),
    };
    this.byId.set(id, req);
    return req;
  }

  /** All asks, Droid-pending ones first, then the client-created ones. */
  all(sessions: SessionManagerPending): V2PermissionRequest[] {
    return [...sessions.pendingPermissions().map(toV2PermissionRequest), ...this.byId.values()];
  }

  forSession(sessions: SessionManagerPending, sessionID: string): V2PermissionRequest[] {
    return this.all(sessions).filter((p) => p.sessionID === sessionID);
  }

  find(sessions: SessionManagerPending, sessionID: string, requestID: string): V2PermissionRequest | undefined {
    return this.all(sessions).find((p) => p.id === requestID && p.sessionID === sessionID);
  }

  /** True when the request was created through the API (not Droid's pending set). */
  hasOwn(requestID: string): boolean {
    return this.byId.has(requestID);
  }

  remove(requestID: string): boolean {
    return this.byId.delete(requestID);
  }
}

/** Structural subset the registry needs from `SessionManagerLike`. */
interface SessionManagerPending {
  pendingPermissions(): OCPermissionRequest[];
}

// ---------------------------------------------------------------------
// the sub-router factory
// ---------------------------------------------------------------------

export function createInteractiveRoutes(ctx: V2Context): V2SubRouter {
  const registry = new ApiPermissionRegistry();

  return async (req, res, url, path, method, directory) => {
    if (await topPermissionRoutes(ctx, registry, req, res, url, path, method, directory)) return true;
    if (path === "/api/form" && method === "GET") {
      ctx.sendJson(res, 200, {
        location: { directory },
        data: ctx.forms.list().map((f) => ({ ...f, sessionID: publicSessionID(ctx, f.sessionID) })),
      });
      return true;
    }
    if (await blobRoutes(ctx, req, res, url, path, method)) return true;
    return sessionRoutes(ctx, registry, req, res, url, path, method);
  };
}

// ----------------------------------------------------------------
// top-level permission routes
// ----------------------------------------------------------------

async function topPermissionRoutes(
  ctx: V2Context,
  registry: ApiPermissionRegistry,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  method: string,
  directory: string,
): Promise<boolean> {
  if (path === "/api/permission/request" && method === "GET") {
    ctx.sendJson(res, 200, { location: { directory }, data: registry.all(ctx.sessions) });
    return true;
  }
  if (path === "/api/permission/saved" && method === "GET") {
    const projectID = url.searchParams.get("projectID") ?? resolve(directory);
    const data = ctx.permissions !== undefined ? ctx.permissions.list(projectID) : [];
    ctx.sendJson(res, 200, { data });
    return true;
  }
  const saved = path.match(/^\/api\/permission\/saved\/([^/]+)$/);
  if (saved === null) return false;
  const id = decodeURIComponent(saved[1]!);
  if (method === "PATCH") {
    const body = await readJson(ctx, req);
    if (body === undefined || body === null || typeof body !== "object" || Array.isArray(body)) {
      ctx.sendError(res, 400, "InvalidRequestError", "request body must be a JSON object");
      return true;
    }
    const record = body as Record<string, unknown>;
    const patch: { action?: string | null; resource?: string | null } = {};
    for (const key of Object.keys(record)) {
      if (key !== "action" && key !== "resource") {
        ctx.sendError(res, 400, "InvalidRequestError", `unknown field: ${key}`);
        return true;
      }
    }
    if ("action" in record) {
      const v = record.action;
      if (v !== null && typeof v !== "string") {
        ctx.sendError(res, 400, "InvalidRequestError", "action must be a string or null");
        return true;
      }
      patch.action = v as string | null;
    }
    if ("resource" in record) {
      const v = record.resource;
      if (v !== null && typeof v !== "string") {
        ctx.sendError(res, 400, "InvalidRequestError", "resource must be a string or null");
        return true;
      }
      patch.resource = v as string | null;
    }
    const updated = ctx.permissions?.update(id, patch);
    if (updated === undefined) {
      sendTagged(ctx, res, 404, "PermissionSavedNotFoundError", `saved permission not found: ${id}`, { id });
      return true;
    }
    ctx.sendJson(res, 200, { data: updated });
    return true;
  }
  if (method === "DELETE") {
    ctx.permissions?.delete(id);
    ctx.sendEmpty(res, 204);
    return true;
  }
  return false;
}

// ----------------------------------------------------------------
// /api/session/:id/permission* and /api/session/:id/form*
// ----------------------------------------------------------------

async function sessionRoutes(
  ctx: V2Context,
  registry: ApiPermissionRegistry,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  method: string,
): Promise<boolean> {
  const m = path.match(/^\/api\/session\/([^/]+)\/(permission|form)(\/.+)?$/);
  if (m === null) return false;
  const sessionID = resolveSessionID(ctx, decodeURIComponent(m[1]!));
  return m[2] === "permission"
    ? permissionRoutes(ctx, registry, req, res, sessionID, m[3] ?? "", method)
    : formRoutes(ctx, req, res, url, sessionID, m[3] ?? "", method);
}

function sessionExists(ctx: V2Context, sessionID: string): boolean {
  return ctx.sessions.get(resolveSessionID(ctx, sessionID)) !== undefined;
}

/** The stored id behind a client-facing id (a client-supplied id is an alias). */
function resolveSessionID(ctx: V2Context, sessionID: string): string {
  try {
    return ctx.sessions.resolveAlias?.(sessionID) ?? sessionID;
  } catch {
    return sessionID;
  }
}

/** The id clients address the session by; every payload reports this one. */
function publicSessionID(ctx: V2Context, sessionID: string): string {
  try {
    return ctx.sessions.getPublicId?.(resolveSessionID(ctx, sessionID)) ?? sessionID;
  } catch {
    return sessionID;
  }
}

async function permissionRoutes(
  ctx: V2Context,
  registry: ApiPermissionRegistry,
  req: IncomingMessage,
  res: ServerResponse,
  sessionID: string,
  sub: string,
  method: string,
): Promise<boolean> {
  if (sub === "" && method === "GET") {
    if (!sessionExists(ctx, sessionID)) {
      sessionNotFound(ctx, res, sessionID);
      return true;
    }
    ctx.sendJson(res, 200, {
      data: registry.forSession(ctx.sessions, sessionID).map((p) => ({ ...p, sessionID: publicSessionID(ctx, p.sessionID) })),
    });
    return true;
  }
  if (sub === "" && method === "POST") {
    if (!sessionExists(ctx, sessionID)) {
      sessionNotFound(ctx, res, sessionID);
      return true;
    }
    const body = await readJson(ctx, req);
    if (body === undefined) {
      ctx.sendError(res, 400, "InvalidRequestError", "request body must be valid JSON");
      return true;
    }
    const created = registry.create(
      sessionID,
      body as { id?: unknown; action?: unknown; resources?: unknown; save?: unknown; metadata?: unknown },
    );
    if (created === undefined) {
      ctx.sendError(res, 400, "InvalidRequestError", "action (string) and resources (string[]) are required");
      return true;
    }
    ctx.sendJson(res, 200, { data: { id: created.id, effect: "ask" } });
    return true;
  }
  const get = sub.match(/^\/([^/]+)$/);
  if (get !== null && method === "GET") {
    const requestID = decodeURIComponent(get[1]!);
    const found = registry.find(ctx.sessions, sessionID, requestID);
    if (found === undefined) {
      permissionNotFound(ctx, res, requestID);
      return true;
    }
    ctx.sendJson(res, 200, { data: { ...found, sessionID: publicSessionID(ctx, found.sessionID) } });
    return true;
  }
  const reply = sub.match(/^\/([^/]+)\/reply$/);
  if (reply !== null && method === "POST") {
    const requestID = decodeURIComponent(reply[1]!);
    const body = (await readJson(ctx, req)) as { decision?: unknown; reply?: unknown } | undefined;
    if (body === undefined) {
      ctx.sendError(res, 400, "InvalidRequestError", "request body must be valid JSON");
      return true;
    }
    // decision first (2.6.6 field), reply as the legacy fallback.
    const decision = body.decision ?? body.reply;
    if (!isDecision(decision)) {
      ctx.sendError(res, 400, "InvalidRequestError", 'decision must be one of "once", "always", "reject"');
      return true;
    }
    if (registry.find(ctx.sessions, sessionID, requestID) === undefined) {
      permissionNotFound(ctx, res, requestID);
      return true;
    }
    if (registry.hasOwn(requestID)) {
      registry.remove(requestID);
    } else {
      const delivered = ctx.sessions.replyPermission(requestID, decision);
      if (!delivered) {
        permissionNotFound(ctx, res, requestID);
        return true;
      }
    }
    ctx.sendEmpty(res, 204);
    return true;
  }
  return false;
}

async function formRoutes(
  ctx: V2Context,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessionID: string,
  sub: string,
  method: string,
): Promise<boolean> {
  if (sub === "" && method === "GET") {
    if (!sessionExists(ctx, sessionID)) {
      sessionNotFound(ctx, res, sessionID);
      return true;
    }
    ctx.sendJson(res, 200, {
      data: ctx.forms.forSession(sessionID).map((f) => ({ ...f, sessionID: publicSessionID(ctx, f.sessionID) })),
    });
    return true;
  }
  if (sub === "" && method === "POST") {
    // `session.form.create`: a client-created form (not a Droid question).
    if (!sessionExists(ctx, sessionID)) {
      sessionNotFound(ctx, res, sessionID);
      return true;
    }
    const body = (await readJson(ctx, req)) as { title?: unknown; fields?: unknown; id?: unknown; metadata?: unknown } | undefined;
    if (body === undefined) {
      ctx.sendError(res, 400, "InvalidRequestError", "request body must be valid JSON");
      return true;
    }
    const created = (ctx.forms as FormBridge).createForm?.(sessionID, {
      title: body.title as string,
      fields: body.fields as never[],
      ...(typeof body.id === "string" ? { id: body.id } : {}),
      ...(body.metadata !== undefined && body.metadata !== null && typeof body.metadata === "object" && !Array.isArray(body.metadata)
        ? { metadata: body.metadata as Record<string, unknown> }
        : {}),
    });
    if (created === undefined) {
      ctx.sendError(res, 501, "NotImplementedError", "form creation is not supported by the configured FormBridge");
      return true;
    }
    if (!created.ok) {
      if (created.reason === "conflict") {
        sendTagged(ctx, res, 409, "ConflictError", `form id already exists`, { id: typeof body.id === "string" ? body.id : "" });
      } else {
        ctx.sendError(res, 400, "InvalidRequestError", "title (string) and fields (non-empty array of field objects) are required");
      }
      return true;
    }
    emitFormEvent(ctx, ctx.defaultDirectory, "form.created", { form: { ...created.form, sessionID: publicSessionID(ctx, created.form.sessionID) } });
    ctx.sendJson(res, 200, { data: { ...created.form, sessionID: publicSessionID(ctx, created.form.sessionID) } });
    return true;
  }
  const single = sub.match(/^\/([^/]+)$/);
  if (single !== null && method === "GET") {
    const formID = decodeURIComponent(single[1]!);
    const form = ctx.forms.get(formID);
    if (form === undefined || form.sessionID !== sessionID) {
      formNotFound(ctx, res, formID);
      return true;
    }
    // GET single form returns Form.Detail (adds the required `state`).
    const detail: Record<string, unknown> = {
      id: form.id,
      sessionID: publicSessionID(ctx, form.sessionID),
      title: form.title,
      fields: form.fields,
      state: { status: "pending" },
    };
    if (form.metadata !== undefined) detail.metadata = form.metadata;
    ctx.sendJson(res, 200, { data: detail });
    return true;
  }
  if (single !== null && method === "DELETE") {
    const formID = decodeURIComponent(single[1]!);
    const form = ctx.forms.get(formID);
    if (form === undefined || form.sessionID !== sessionID) {
      formNotFound(ctx, res, formID);
      return true;
    }
    const clientCreated = ctx.forms instanceof FormBridge && ctx.forms.isClientCreated(formID);
    ctx.forms.cancel(formID, url.searchParams.get("message") ?? undefined);
    if (clientCreated) {
      emitFormEvent(ctx, ctx.defaultDirectory, "form.cancelled", { id: formID, sessionID: publicSessionID(ctx, sessionID) });
    }
    ctx.sendEmpty(res, 204);
    return true;
  }
  const reply = sub.match(/^\/([^/]+)\/reply$/);
  if (reply !== null && method === "POST") {
    const formID = decodeURIComponent(reply[1]!);
    const form = ctx.forms.get(formID);
    if (form === undefined || form.sessionID !== sessionID) {
      formNotFound(ctx, res, formID);
      return true;
    }
    const body = (await readJson(ctx, req)) as { answer?: unknown } | undefined;
    if (
      body === undefined ||
      body.answer === undefined ||
      body.answer === null ||
      typeof body.answer !== "object" ||
      Array.isArray(body.answer)
    ) {
      ctx.sendError(res, 400, "InvalidRequestError", "body must be { answer: Record<key, string|string[]|number|boolean> }");
      return true;
    }
    // Client-created forms have no Droid question behind them — capture that
    // before delivery settles the form, then announce the reply on SSE.
    const clientCreated = ctx.forms instanceof FormBridge && ctx.forms.isClientCreated(formID);
    const result = deliverFormReply(ctx, formID, body.answer as V2FormAnswer);
    if (result.status === "invalid") {
      sendTagged(ctx, res, 400, "FormInvalidAnswerError", result.message, { id: formID });
      return true;
    }
    if (result.status !== "ok") {
      formNotFound(ctx, res, formID);
      return true;
    }
    if (clientCreated) {
      emitFormEvent(ctx, ctx.defaultDirectory, "form.replied", { id: formID, sessionID: publicSessionID(ctx, sessionID), answer: body.answer });
    }
    ctx.sendEmpty(res, 204);
    return true;
  }
  return false;
}

/**
 * Deliver a validated `Form.Answer` through the FormBridge into
 * `sessions.replyQuestion`. The concrete `FormBridge.applyReply` gives the
 * invalid/unknown/gone split; a foreign bridge implementation falls back to
 * the plain `reply()` boolean.
 */
function deliverFormReply(ctx: V2Context, formID: string, answer: V2FormAnswer): ReplyResult | { status: "ok" } | { status: "unknown" } {
  const bridge = ctx.forms;
  if (bridge instanceof FormBridge) return bridge.applyReply(formID, answer);
  return bridge.reply(formID, answer) ? { status: "ok" } : { status: "unknown" };
}

// ----------------------------------------------------------------
// /api/experimental/blob*
// ----------------------------------------------------------------

async function blobRoutes(ctx: V2Context, req: IncomingMessage, res: ServerResponse, url: URL, path: string, method: string): Promise<boolean> {
  const base = "/api/experimental/blob";
  if (path !== base && !path.startsWith(`${base}/`)) return false;
  const blobs = ctx.blobs as BlobStore;
  const sub = path.slice(base.length);

  if (sub === "" && method === "POST") {
    const name = url.searchParams.get("name") ?? "";
    const sessionID = url.searchParams.get("sessionID") ?? undefined;
    if (sessionID !== undefined && !/^ses/.test(sessionID)) {
      ctx.sendError(res, 400, "InvalidRequestError", "sessionID must be a ^ses-prefixed session id");
      return true;
    }
    if (sessionID !== undefined && !sessionExists(ctx, sessionID)) {
      sessionNotFound(ctx, res, sessionID);
      return true;
    }
    let bytes: Buffer;
    try {
      // Small headroom over the cap so over-limit bodies are read to the end
      // and answered with a clean 400 (put enforces the real 20 MB cap)
      // instead of tearing down the socket mid-request.
      bytes = await ctx.readRawBody(req, MAX_BLOB_BYTES + 1024 * 1024);
    } catch {
      ctx.sendError(res, 400, "InvalidRequestError", `blob exceeds the ${MAX_BLOB_BYTES} byte limit`);
      return true;
    }
    const contentType = req.headers["content-type"];
    const mimeHint = typeof contentType === "string" && contentType !== "" ? contentType.split(";")[0]!.trim() : undefined;
    try {
      const info = await blobs.put(name, bytes, sessionID, mimeHint);
      ctx.sendJson(res, 200, { data: info });
    } catch (err) {
      sendBlobError(ctx, res, err);
    }
    return true;
  }

  if (sub === "" && method === "GET") {
    let items = blobs.list();
    const sessionID = url.searchParams.get("sessionID");
    const mime = url.searchParams.get("mime");
    if (sessionID !== null) items = items.filter((b) => b.sessionID === sessionID);
    if (mime !== null && mime !== "") items = items.filter((b) => b.mime.startsWith(mime));
    const limitRaw = url.searchParams.get("limit");
    let limit = 50;
    if (limitRaw !== null) {
      limit = Number.parseInt(limitRaw, 10);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_BLOBS) {
        ctx.sendError(res, 400, "InvalidRequestError", `limit must be an integer between 1 and ${MAX_LIST_BLOBS}`);
        return true;
      }
    }
    const cursorRaw = url.searchParams.get("cursor");
    // Cursor semantics (opaque base64url JSON): "list strictly after this
    // sort key", newest first. `previous` walks one page back by pointing at
    // the key of the item right before the page start.
    let start = 0;
    let previous: string | null = null;
    if (cursorRaw !== null && cursorRaw !== "") {
      const key = decodeCursor(cursorRaw);
      if (key === undefined) {
        ctx.sendError(res, 400, "InvalidRequestError", "cursor is not a valid page cursor");
        return true;
      }
      start = items.findIndex((b) => listKey(b) < key);
      if (start < 0) start = items.length;
      previous = start > 0 ? encodeCursor(listKey(items[start - 1]!)) : null;
    }
    const window = items.slice(start);
    const page = window.slice(0, limit);
    const truncated = window.length > page.length;
    const next = truncated && page.length > 0 ? encodeCursor(listKey(page[page.length - 1]!)) : null;
    ctx.sendJson(res, 200, {
      data: page,
      cursor: { previous, next },
    });
    return true;
  }

  const single = path.match(/^\/api\/experimental\/blob\/([^/]+)$/);
  if (single !== null && method === "GET") {
    const blobID = decodeURIComponent(single[1]!);
    const info = blobs.get(blobID);
    if (info === undefined) {
      blobNotFound(ctx, res, blobID);
      return true;
    }
    ctx.sendJson(res, 200, { data: info });
    return true;
  }

  if (single !== null && method === "PATCH") {
    const blobID = decodeURIComponent(single[1]!);
    const body = (await readJson(ctx, req)) as { name?: unknown; metadata?: unknown } | undefined;
    if (body === undefined || (body.name === undefined && body.metadata === undefined)) {
      ctx.sendError(res, 400, "InvalidRequestError", "body must be { name?: string|null, metadata?: object|null }");
      return true;
    }
    if (body.name !== undefined && body.name !== null && typeof body.name !== "string") {
      ctx.sendError(res, 400, "InvalidRequestError", "name must be a string or null");
      return true;
    }
    if (body.metadata !== undefined && body.metadata !== null && (typeof body.metadata !== "object" || Array.isArray(body.metadata))) {
      ctx.sendError(res, 400, "InvalidRequestError", "metadata must be an object or null");
      return true;
    }
    const updated = blobs.update(blobID, {
      ...(body.name !== undefined ? { name: body.name as string | null } : {}),
      ...(body.metadata !== undefined ? { metadata: body.metadata as Record<string, unknown> | null } : {}),
    });
    if (updated === undefined) {
      blobNotFound(ctx, res, blobID);
      return true;
    }
    ctx.sendJson(res, 200, { data: updated });
    return true;
  }

  if (single !== null && method === "DELETE") {
    const blobID = decodeURIComponent(single[1]!);
    try {
      if (!blobs.delete(blobID)) {
        blobNotFound(ctx, res, blobID);
        return true;
      }
      ctx.sendEmpty(res, 204);
    } catch (err) {
      sendBlobError(ctx, res, err);
    }
    return true;
  }

  const content = path.match(/^\/api\/experimental\/blob\/([^/]+)\/content$/);
  if (content !== null && method === "GET") {
    const blobID = decodeURIComponent(content[1]!);
    const info = blobs.get(blobID);
    const bytes = info !== undefined ? blobs.read(blobID) : undefined;
    if (info === undefined || bytes === undefined) {
      blobNotFound(ctx, res, blobID);
      return true;
    }
    sendBlobContent(res, req, blobID, bytes, info.mime);
    return true;
  }

  return false;
}

function decodeCursor(cursorRaw: string): string | undefined {
  try {
    const decoded = JSON.parse(Buffer.from(cursorRaw, "base64url").toString("utf8")) as { key?: unknown };
    return typeof decoded.key === "string" ? decoded.key : undefined;
  } catch {
    return undefined;
  }
}

/** Opaque page cursor: base64url-encoded JSON carrying the sort key. */
function encodeCursor(key: string): string {
  return Buffer.from(JSON.stringify({ key }), "utf8").toString("base64url");
}

function sendBlobError(ctx: V2Context, res: ServerResponse, err: unknown): void {
  if (err instanceof BlobError) {
    switch (err.kind) {
      case "too-large":
      case "invalid-id":
      case "invalid-uri":
      case "outside-directory":
      case "io":
      case "not-found":
        ctx.sendError(res, 400, "InvalidRequestError", err.message);
        return;
    }
  }
  ctx.sendError(res, 500, "UnknownError", err instanceof Error ? err.message : String(err));
}

/** Content streaming with ETag / If-None-Match / single Range support. */
function sendBlobContent(res: ServerResponse, req: IncomingMessage, blobID: string, bytes: Buffer, mime: string): void {
  const etag = `"${blobID.slice(-12)}-${bytes.length.toString(16)}"`;
  const ifNoneMatch = req.headers["if-none-match"];
  if (typeof ifNoneMatch === "string" && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch === "*")) {
    res.writeHead(304, { ETag: etag }).end();
    return;
  }
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === "string") {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (m !== null && (m[1] !== "" || m[2] !== "")) {
      let start: number;
      let end: number;
      if (m[1] === "") {
        // suffix range: the last N bytes
        const n = Number.parseInt(m[2]!, 10);
        if (n === 0 || bytes.length === 0) {
          res.writeHead(416, { "Content-Range": `bytes */${bytes.length}` }).end();
          return;
        }
        start = Math.max(0, bytes.length - n);
        end = bytes.length - 1;
      } else {
        start = Number.parseInt(m[1]!, 10);
        end = m[2] === "" ? bytes.length - 1 : Math.min(Number.parseInt(m[2]!, 10), bytes.length - 1);
      }
      if (start > end || start >= bytes.length) {
        res.writeHead(416, { "Content-Range": `bytes */${bytes.length}` }).end();
        return;
      }
      const slice = bytes.subarray(start, end + 1);
      res.writeHead(206, {
        "Content-Type": mime,
        "Content-Length": slice.length,
        "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
        ETag: etag,
        "Accept-Ranges": "bytes",
      }).end(slice);
      return;
    }
  }
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Length": bytes.length,
    ETag: etag,
    "Accept-Ranges": "bytes",
  }).end(bytes);
}
