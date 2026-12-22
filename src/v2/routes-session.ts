/**
 * Track A session / message routes for the OpenCode 2.6.6 surface.
 *
 * Covers `/api/session*`: listing with filters + cursor pagination, create
 * (idempotent by id), get/patch/delete, messages + cursor pagination, prompt
 * (with BlobStore attachment resolution), fork, compact, interrupt, agent and
 * model switching, viewed, inbox (steer/queue), command, plus the OpenAPI
 * session-context/diff/synthetic helpers. Permission and form sub-routes under
 * `/api/session/:id` are deliberately left for Track C.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { relative, resolve } from "node:path";
import type { OCSession } from "../types.js";
import {
  toV2Message,
  toV2MessageId,
  toV2ModelRef,
  toV2Session,
  toV2SessionId,
  fromV2SessionId,
  subpathOf,
  type ModelRefLike,
} from "./serializers.js";
import {
  genV2Id,
  V2_ERROR_TAGS,
  type ManagedSessionLike,
  type SessionManagerLike,
  type V2Context,
  type V2Envelope,
  type V2FileAttachment,
  type V2InboxUser,
  type V2ModelRef,
  type V2ResolvedAttachment,
  type V2SubRouter,
} from "./types.js";

type Json = Record<string, unknown>;
type Delivery = "steer" | "queue";

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function validDelivery(value: unknown): value is Delivery {
  return value === "steer" || value === "queue";
}

function validMention(value: unknown): Json | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.start !== "number" || typeof value.end !== "number" || typeof value.text !== "string") {
    return undefined;
  }
  return { start: value.start, end: value.end, text: value.text };
}

function decodeDataUrl(url: string): { mime: string; base64: string } | undefined {
  const m = /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/s.exec(url);
  if (m === null) return undefined;
  const mime = m[1] || "";
  const params = (m[2] ?? "").split(";").filter(Boolean);
  const payload = m[3] ?? "";
  try {
    let bytes: Buffer;
    if (params.includes("base64")) {
      bytes = Buffer.from(payload.replace(/\s+/g, ""), "base64");
    } else {
      bytes = Buffer.from(decodeURIComponent(payload), "utf8");
    }
    return { mime, base64: bytes.toString("base64") };
  } catch {
    return undefined;
  }
}

interface InboxBase {
  id: string;
  sessionID: string;
  time: { created: number };
  delivery: Delivery;
}

interface InboxUserItem extends InboxBase {
  type: "user";
  payload: Json;
}

interface InboxSyntheticItem extends InboxBase {
  type: "synthetic";
  payload: Json;
}

interface InboxCompactionItem extends InboxBase {
  type: "compaction";
  payload: Json;
}

type InboxItem = InboxUserItem | InboxSyntheticItem | InboxCompactionItem;

interface SessionOverlay {
  forcedV2Id?: string;
  agent?: string;
  model?: V2ModelRef;
  title?: string;
  metadata?: Json | null;
  permissions?: unknown[];
  archived?: number | null;
  viewed?: number;
  fork?: { sessionID: string; boundary: { type: "before" | "through"; messageID: string } };
  environment?: Record<string, string>;
}

interface ResolvedSession {
  key: string;
  managed: ManagedSessionLike;
}

interface SessionListState {
  k: "s";
  o: number;
  order: "asc" | "desc";
  limit: number;
  search: string | undefined;
  parentID: string | undefined;
  archived: "true" | "false" | undefined;
  directory: string | undefined;
  project: string | undefined;
  subpath: string | undefined;
}

interface MessageListState {
  k: "m";
  o: number;
  order: "asc" | "desc";
  limit: number;
  type: string | undefined;
}

type CursorState = SessionListState | MessageListState;

const ALLOWED_MESSAGE_TYPES = new Set([
  "agent-switched",
  "model-switched",
  "location-switched",
  "user",
  "synthetic",
  "system",
  "skill",
  "shell",
  "assistant",
  "compaction",
  "idle",
]);

function encodeCursorState(state: CursorState): string {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

function decodeCursorState(raw: string): CursorState | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!isRecord(parsed)) return undefined;
    if (parsed.k !== "s" && parsed.k !== "m") return undefined;
    if (typeof parsed.o !== "number" || !Number.isInteger(parsed.o) || parsed.o < 0) return undefined;
    if (parsed.order !== "asc" && parsed.order !== "desc") return undefined;
    if (typeof parsed.limit !== "number" || !Number.isInteger(parsed.limit) || parsed.limit < 1) return undefined;
    if (parsed.k === "s") {
      const optionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";
      if (
        !optionalString(parsed.search) ||
        !optionalString(parsed.parentID) ||
        !optionalString(parsed.directory) ||
        !optionalString(parsed.project) ||
        !optionalString(parsed.subpath)
      ) {
        return undefined;
      }
      if (parsed.archived !== undefined && parsed.archived !== "true" && parsed.archived !== "false") {
        return undefined;
      }
      return {
        k: "s",
        o: parsed.o,
        order: parsed.order,
        limit: parsed.limit,
        search: parsed.search,
        parentID: parsed.parentID,
        archived: parsed.archived as "true" | "false" | undefined,
        directory: parsed.directory,
        project: parsed.project,
        subpath: parsed.subpath,
      };
    }
    if (parsed.type !== undefined && typeof parsed.type !== "string") return undefined;
    return { k: "m", o: parsed.o, order: parsed.order, limit: parsed.limit, type: parsed.type };
  } catch {
    return undefined;
  }
}

function parseLimit(raw: string | null, fallback: number): { ok: true; value: number } | { ok: false } {
  if (raw === null || raw === "") return { ok: true, value: fallback };
  if (!/^\d+$/.test(raw.trim())) return { ok: false };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return { ok: false };
  return { ok: true, value: n };
}

function parseOrder(raw: string | null): "asc" | "desc" | undefined {
  if (raw === null || raw === "") return "desc";
  return raw === "asc" || raw === "desc" ? raw : undefined;
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

export function createSessionRoutes(ctx: V2Context): V2SubRouter {
  const overlays = new Map<string, SessionOverlay>();
  const inbox = new Map<string, InboxItem[]>();
  const aliases = new Map<string, string>();

  function overlayKey(managed: ManagedSessionLike, key: string): string {
    return toV2SessionId(managed.info.id !== "" ? managed.info.id : key);
  }

  function getOverlay(managed: ManagedSessionLike, key: string): SessionOverlay | undefined {
    return overlays.get(overlayKey(managed, key));
  }

  function ensureOverlay(managed: ManagedSessionLike, key: string): SessionOverlay {
    const k = overlayKey(managed, key);
    let ov = overlays.get(k);
    if (ov === undefined) {
      ov = {};
      overlays.set(k, ov);
    }
    return ov;
  }

  function publicSessionId(managed: ManagedSessionLike, key: string): string {
    const ov = getOverlay(managed, key);
    return ov?.forcedV2Id ?? ctx.sessions.getPublicId?.(key) ?? toV2SessionId(managed.info.id !== "" ? managed.info.id : key);
  }

  function serializeManaged(managed: ManagedSessionLike, key: string) {
    const ov = getOverlay(managed, key);
    let metadata: Json | null | undefined;
    if (ov !== undefined && Object.prototype.hasOwnProperty.call(ov, "metadata")) {
      metadata = ov.metadata ?? null;
    }
    const hookAgent =
      typeof ctx.sessions.getSessionAgent === "function" ? ctx.sessions.getSessionAgent(key) : undefined;
    return toV2Session(managed.info, {
      id: ov?.forcedV2Id ?? ctx.sessions.getPublicId?.(key),
      model: ov?.model ?? managed.model,
      agent: ov?.agent ?? managed.agentMode ?? hookAgent ?? "build",
      metadata,
      permissions: ov?.permissions,
      title: ov?.title,
      viewed: ov?.viewed,
      archived: ov?.archived,
      fork: ov?.fork,
    });
  }

  function rememberAlias(alias: string | undefined, key: string): void {
    if (alias !== undefined && alias !== "") aliases.set(alias, key);
  }

  function resolveSession(rawId: string): ResolvedSession | undefined {
    const tried = new Set<string>();
    const tryKey = (candidate: string | undefined): ResolvedSession | undefined => {
      if (candidate === undefined || candidate === "" || tried.has(candidate)) return undefined;
      tried.add(candidate);
      const managed = ctx.sessions.get(candidate);
      return managed !== undefined ? { key: candidate, managed } : undefined;
    };

    const direct = tryKey(rawId);
    if (direct !== undefined) return direct;

    const aliased = aliases.get(rawId) ?? aliases.get(toV2SessionId(rawId));
    if (aliased !== undefined) {
      const found = tryKey(aliased);
      if (found !== undefined) return found;
    }

    // Durable alias: client-supplied ids recorded via POST /api/session survive
    // an adapter restart, so a Rune tab opened before the restart keeps working.
    const durable =
      ctx.sessions.resolveAlias?.(rawId) ?? ctx.sessions.resolveAlias?.(toV2SessionId(rawId));
    if (durable !== undefined) {
      const found = tryKey(durable);
      if (found !== undefined) return found;
    }

    const legacy = fromV2SessionId(rawId);
    const fromLegacy = tryKey(legacy);
    if (fromLegacy !== undefined) return fromLegacy;

    const normalized = toV2SessionId(rawId);
    const fromNormalized = tryKey(normalized);
    if (fromNormalized !== undefined) return fromNormalized;

    // Last-resort alias lookup: an alias might have been recorded under the
    // normalized form of a raw legacy id.
    for (const [alias, target] of aliases) {
      if (toV2SessionId(alias) === toV2SessionId(rawId)) {
        const found = tryKey(target);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }

  function requireSession(res: ServerResponse, rawId: string): ResolvedSession | undefined {
    const resolved = resolveSession(rawId);
    if (resolved === undefined) {
      ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `session not found: ${rawId}`);
    }
    return resolved;
  }

  /**
   * The pending inbox. The SessionManager's runtime steer queue is the source
   * of truth: a route-enqueued item is pending only while it is still waiting
   * there. Once Droid takes it into the turn it leaves the queue, so the item is
   * dropped and `session.inbox.delivered` is emitted (OpenAPI 2.6.6). A restart
   * starts from an empty map, so a delivered item can never reappear.
   */
  function inboxFor(managed: ManagedSessionLike, key: string): InboxItem[] {
    const k = overlayKey(managed, key);
    const sessionID = publicSessionId(managed, key);
    const steered = typeof ctx.sessions.steeredItems === "function" ? (ctx.sessions.steeredItems(key) ?? []) : [];
    const pendingDeliveries =
      typeof ctx.sessions.pendingDeliveries === "function" ? (ctx.sessions.pendingDeliveries(key) ?? []) : [];
    const pendingIds = new Set([
      ...steered.map((entry) => entry.id),
      ...pendingDeliveries.map((entry) => entry.id),
    ].filter((id) => typeof id === "string" && id !== ""));
    const pending: InboxItem[] = [];
    for (const item of inbox.get(k) ?? []) {
      if (pendingIds.has(item.id)) {
        pending.push(item);
        continue;
      }
      // Left the queue without a client cancel (that path removes it first):
      // Droid delivered it into the transcript.
      emitInboxDelivered(managed.info.directory, sessionID, item.id);
    }
    // Runtime entries the route has not seen (e.g. a steer sent through the V1
    // API, or after a restart): expose them while they are queued.
    for (const entry of steered) {
      if (typeof entry?.id !== "string" || entry.id === "" || pending.some((x) => x.id === entry.id)) continue;
      pending.push({
        id: entry.id,
        sessionID,
        time: { created: Date.now() },
        type: "user",
        payload: { text: typeof entry.text === "string" ? entry.text : "" },
        delivery: "steer",
      });
    }
    // Parked resume:false messages are pending too, and must stay visible after
    // an adapter restart (their payload lives in the registry, not the route map).
    for (const entry of pendingDeliveries) {
      if (typeof entry?.id !== "string" || entry.id === "" || pending.some((x) => x.id === entry.id)) continue;
      pending.push({
        id: entry.id,
        sessionID,
        time: { created: Date.now() },
        type: "user",
        payload: { text: typeof entry.text === "string" ? entry.text : "" },
        delivery: entry.delivery === "queue" ? "queue" : "steer",
      });
    }
    inbox.set(k, pending);
    return pending;
  }

  function emit(
    directory: string,
    type: string,
    data: Json,
    opts: { durable: boolean; aggregateID?: string; version?: 1 | 2 },
  ): void {
    const event: V2Envelope = {
      id: genV2Id("evt"),
      created: Date.now(),
      type,
      location: { directory },
      data,
    };
    if (opts.durable) {
      const agg =
        opts.aggregateID ??
        (typeof data.sessionID === "string"
          ? data.sessionID
          : typeof data.projectID === "string"
            ? data.projectID
            : "global");
      // The shared per-aggregate counter (Phase 2): the SSE translator draws
      // from the same source, so route-direct and translated durable events
      // stay strictly monotonic per aggregate.
      event.durable = { aggregateID: agg, seq: ctx.durableSeq.next(agg), version: opts.version ?? 1 };
    }
    try {
      ctx.emitV2Event(directory, event);
    } catch {
      /* SSE fanout must never break the HTTP response */
    }
  }

  async function readBody(req: IncomingMessage): Promise<Json | undefined> {
    try {
      const body = await ctx.readJsonBody(req);
      if (body === null || body === undefined) return {};
      return isRecord(body) ? body : undefined;
    } catch {
      return undefined;
    }
  }

  function badBody(res: ServerResponse, message = "invalid JSON body"): void {
    ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, message);
  }

  function emitInboxEnqueued(directory: string, sessionID: string, item: InboxItem): void {
    emit(
      directory,
      "session.inbox.enqueued",
      {
        sessionID,
        inboxID: item.id,
        item: { type: item.type, payload: item.payload, delivery: item.delivery },
      },
      { durable: true },
    );
  }

  function emitInboxDelivered(directory: string, sessionID: string, inboxID: string): void {
    emit(directory, "session.inbox.delivered", { sessionID, inboxID }, { durable: true });
  }

  function emitInboxCancelled(directory: string, sessionID: string, inboxID: string): void {
    emit(directory, "session.inbox.cancelled", { sessionID, inboxID }, { durable: true });
  }

  // -----------------------------------------------------------------
  // Shared request builders
  // -----------------------------------------------------------------

  async function resolvePromptFiles(
    filesInput: Json[],
    directory: string,
  ): Promise<{ ok: true; resolved: V2ResolvedAttachment[] } | { ok: false; status: number; tag: string; message: string }> {
    if (filesInput.length === 0) return { ok: true, resolved: [] };
    const blobs = ctx.blobs;
    if (blobs === undefined || typeof blobs.resolveAttachments !== "function") {
      return {
        ok: false,
        status: 501,
        tag: V2_ERROR_TAGS.notImplemented,
        message: "attachment resolution is unavailable (BlobStore not configured)",
      };
    }
    try {
      const raw = await blobs.resolveAttachments(filesInput as unknown as V2FileAttachment[], directory);
      const resolved: V2ResolvedAttachment[] = [];
      for (let i = 0; i < filesInput.length; i += 1) {
        const item = Array.isArray(raw) ? raw[i] : undefined;
        const rec: Json = isRecord(item) ? item : {};
        const fallbackUri = typeof filesInput[i]?.uri === "string" ? (filesInput[i]!.uri as string) : "";
        const mime = typeof rec.mime === "string" && rec.mime !== "" ? rec.mime : "application/octet-stream";
        const url = typeof rec.url === "string" && rec.url !== "" ? rec.url : fallbackUri;
        const att: V2ResolvedAttachment = { mime, url };
        if (typeof rec.filename === "string" && rec.filename !== "") att.filename = rec.filename;
        resolved.push(att);
      }
      return { ok: true, resolved };
    } catch (err) {
      return {
        ok: false,
        status: 400,
        tag: V2_ERROR_TAGS.invalidRequest,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function responseFileAttachment(input: Json, resolved: V2ResolvedAttachment | undefined): Json {
    const uri = typeof input.uri === "string" ? input.uri : "";
    const parsedInput = uri.startsWith("data:") ? decodeDataUrl(uri) : undefined;
    const resolvedUrl = resolved?.url ?? "";
    const parsedResolved = parsedInput === undefined && resolvedUrl.startsWith("data:") ? decodeDataUrl(resolvedUrl) : undefined;
    const data = parsedInput?.base64 ?? parsedResolved?.base64 ?? "";
    const mime =
      (resolved?.mime !== undefined && resolved.mime !== "" ? resolved.mime : undefined) ??
      parsedInput?.mime ??
      parsedResolved?.mime ??
      "application/octet-stream";
    const out: Json = {
      data,
      mime: mime !== "" ? mime : "application/octet-stream",
      source: parsedInput !== undefined || parsedResolved !== undefined ? { type: "inline" } : { type: "uri", uri },
    };
    const name =
      typeof input.name === "string" && input.name !== ""
        ? input.name
        : resolved?.filename !== undefined && resolved.filename !== ""
          ? resolved.filename
          : undefined;
    if (name !== undefined) out.name = name;
    if (typeof input.description === "string") out.description = input.description;
    const mention = validMention(input.mention);
    if (mention !== undefined) out.mention = mention;
    return out;
  }

  function responseAgents(input: Json[]): Json[] {
    const out: Json[] = [];
    for (const item of input) {
      const name = typeof item.name === "string" ? item.name : "";
      if (name === "") continue;
      const entry: Json = { name };
      const mention = validMention(item.mention);
      if (mention !== undefined) entry.mention = mention;
      out.push(entry);
    }
    return out;
  }

  function responseSkills(input: Json[]): Json[] {
    const out: Json[] = [];
    for (const item of input) {
      const id = typeof item.id === "string" ? item.id : "";
      if (id === "") continue;
      const name = typeof item.name === "string" && item.name !== "" ? item.name : id;
      const entry: Json = { id, name };
      if (typeof item.text === "string") entry.text = item.text;
      const mention = validMention(item.mention);
      if (mention !== undefined) entry.mention = mention;
      out.push(entry);
    }
    return out;
  }

  function validateStringArrayField(body: Json, field: "files" | "agents" | "skills"): Json[] | undefined {
    const value = body[field];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) return undefined;
    for (const item of value) {
      if (!isRecord(item)) return undefined;
      if (field === "files" && typeof item.uri !== "string") return undefined;
      if (field === "agents" && typeof item.name !== "string") return undefined;
      if (field === "skills" && typeof item.id !== "string") return undefined;
    }
    return value as Json[];
  }

  function normalizeListSearch(state: SessionListState, all: OCSession[]): OCSession[] {
    let infos = all;
    if (state.directory !== undefined) {
      infos = infos.filter((s) => samePath(s.directory, state.directory!));
    }
    if (state.project !== undefined) {
      infos = infos.filter(
        (s) => s.projectID === state.project || samePath(s.directory, state.project!) || samePath(s.projectID, state.project!),
      );
    }
    if (state.subpath !== undefined) {
      const base = state.project ?? state.directory ?? ctx.defaultDirectory;
      const wanted = state.subpath.replace(/^\/+/, "");
      infos = infos.filter((s) => {
        const rel = relative(resolve(base), resolve(s.directory)).replaceAll("\\", "/");
        return rel !== "" && rel !== "." && !rel.startsWith("..") && rel === wanted;
      });
    }
    if (state.parentID !== undefined) {
      if (state.parentID === "null") {
        infos = infos.filter(
          (s) =>
            typeof s.parentID !== "string" || s.parentID === "" || s.parentID.trim() === "",
        );
      } else {
        const wanted = toV2SessionId(state.parentID);
        infos = infos.filter((s) => typeof s.parentID === "string" && toV2SessionId(s.parentID) === wanted);
      }
    }
    if (state.archived !== undefined) {
      const wantArchived = state.archived === "true";
      infos = infos.filter((s) => (s.time?.archived !== undefined) === wantArchived);
    }
    if (state.search !== undefined && state.search !== "") {
      const needle = state.search.toLowerCase();
      infos = infos.filter((s) => s.title.toLowerCase().includes(needle));
    }
    const sorted = [...infos].sort((a, b) => {
      const at = a.time?.updated ?? a.time?.created ?? 0;
      const bt = b.time?.updated ?? b.time?.created ?? 0;
      if (state.order === "asc") return at - bt || a.id.localeCompare(b.id);
      return bt - at || a.id.localeCompare(b.id);
    });
    return sorted;
  }

  // -----------------------------------------------------------------
  // Route implementation
  // -----------------------------------------------------------------

  const sub: V2SubRouter = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
    method: string,
    _directory: string,
  ): Promise<boolean> => {
    const M = method.toUpperCase();

    // --- GET /api/session ---
    if (path === "/api/session" && M === "GET") {
      const cursorRaw = url.searchParams.get("cursor");
      let state: SessionListState;
      if (cursorRaw !== null && cursorRaw !== "") {
        const decoded = decodeCursorState(cursorRaw);
        if (decoded === undefined || decoded.k !== "s") {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "invalid cursor");
          return true;
        }
        state = decoded;
      } else {
        const limitParsed = parseLimit(url.searchParams.get("limit"), 50);
        if (!limitParsed.ok) {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "limit must be a positive integer");
          return true;
        }
        const order = parseOrder(url.searchParams.get("order"));
        if (order === undefined) {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "order must be asc or desc");
          return true;
        }
        const archivedRaw = url.searchParams.get("archived");
        if (archivedRaw !== null && archivedRaw !== "" && archivedRaw !== "true" && archivedRaw !== "false") {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "archived must be true or false");
          return true;
        }
        const optionalParam = (name: string): string | undefined => {
          const v = url.searchParams.get(name);
          return v === null || v === "" ? undefined : v;
        };
        state = {
          k: "s",
          o: 0,
          order,
          limit: limitParsed.value,
          search: optionalParam("search"),
          parentID: optionalParam("parentID"),
          archived: archivedRaw === "true" || archivedRaw === "false" ? archivedRaw : undefined,
          directory: optionalParam("directory"),
          project: optionalParam("project"),
          subpath: optionalParam("subpath"),
        };
      }

      const all = normalizeListSearch(state, ctx.sessions.listAll());
      const pageInfos = all.slice(state.o, state.o + state.limit);
      const data = pageInfos.map((info) => {
        const managed =
          ctx.sessions.get(info.id) ??
          resolveSession(info.id)?.managed ?? {
            info,
            status: { type: "idle" as const },
            model: undefined,
            dormant: true,
          };
        return serializeManaged(managed, info.id);
      });
      const previous =
        state.o > 0
          ? encodeCursorState({ ...state, o: Math.max(0, state.o - state.limit) } as CursorState)
          : null;
      const next =
        state.o + state.limit < all.length
          ? encodeCursorState({ ...state, o: state.o + state.limit } as CursorState)
          : null;
      ctx.sendJson(res, 200, { data, cursor: { previous, next } });
      return true;
    }

    // --- POST /api/session ---
    if (path === "/api/session" && M === "POST") {
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      const requestedId = typeof body.id === "string" && body.id !== "" ? body.id : undefined;
      if (body.id !== undefined && body.id !== null && requestedId === undefined) {
        badBody(res, "id must be a non-empty string");
        return true;
      }
      if (body.id !== undefined && body.id !== null && !/^ses/.test(requestedId ?? "")) {
        badBody(res, "id must match ^ses");
        return true;
      }
      if (requestedId !== undefined) {
        const existing = resolveSession(requestedId);
        if (existing !== undefined) {
          ctx.sendJson(res, 200, { data: serializeManaged(existing.managed, existing.key) });
          return true;
        }
      }

      let parentKey: string | undefined;
      let parentPublic: string | undefined;
      let directory = ctx.defaultDirectory;
      if (typeof body.location === "object" && body.location !== null && isRecord(body.location)) {
        if (typeof body.location.directory === "string" && body.location.directory !== "") {
          directory = body.location.directory;
        }
      }
      if (typeof body.parentID === "string" && body.parentID !== "") {
        const parent = resolveSession(body.parentID);
        if (parent === undefined) {
          ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `session not found: ${body.parentID}`);
          return true;
        }
        parentKey = parent.key;
        parentPublic = publicSessionId(parent.managed, parent.key);
        directory = parent.managed.info.directory;
      } else if (body.parentID !== undefined && body.parentID !== null) {
        badBody(res, "parentID must be a session id or null");
        return true;
      }
      const title = typeof body.title === "string" ? body.title : undefined;
      if (body.title !== undefined && body.title !== null && typeof body.title !== "string") {
        badBody(res, "title must be a string or null");
        return true;
      }

      let modelRef: V2ModelRef | undefined;
      if (body.model !== undefined && body.model !== null) {
        modelRef = toV2ModelRef(body.model as ModelRefLike);
        if (modelRef === undefined) {
          badBody(res, "model must be { id, providerID }");
          return true;
        }
      }
      let agent: string | undefined;
      if (typeof body.agent === "string" && body.agent !== "") agent = body.agent;
      else if (body.agent !== undefined && body.agent !== null) {
        badBody(res, "agent must be a string or null");
        return true;
      }
      let metadata: Json | undefined;
      if (body.metadata !== undefined && body.metadata !== null) {
        if (!isRecord(body.metadata)) {
          badBody(res, "metadata must be an object or null");
          return true;
        }
        metadata = body.metadata;
      }
      let permissions: unknown[] | undefined;
      if (body.permissions !== undefined && body.permissions !== null) {
        if (!Array.isArray(body.permissions)) {
          badBody(res, "permissions must be an array or null");
          return true;
        }
        permissions = body.permissions;
      }

      let created: OCSession;
      try {
        created = await ctx.sessions.create(directory, title, parentPublic);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.sendError(res, message.includes("unknown") ? 404 : 400, V2_ERROR_TAGS.invalidRequest, message);
        return true;
      }
      const actualKey = ctx.sessions.get(created.id) !== undefined ? created.id : created.id !== "" ? created.id : requestedId ?? "";
      let managed = ctx.sessions.get(actualKey);
      if (managed === undefined) {
        managed = {
          info: created,
          status: { type: "idle" },
          model: undefined,
          dormant: true,
        };
        // Make sure subsequent operations during this create can see the session.
        rememberAlias(actualKey, actualKey);
      }
      const ov = ensureOverlay(managed, actualKey);
      if (requestedId !== undefined) {
        ov.forcedV2Id = requestedId;
        rememberAlias(requestedId, actualKey);
        rememberAlias(body.id === undefined ? undefined : String(body.id), actualKey);
        rememberAlias(toV2SessionId(String(body.id)), actualKey);
        // The in-memory aliases die with the process; persist the mapping so the
        // id the client already uses keeps resolving after an adapter restart.
        ctx.sessions.rememberAlias?.(actualKey, requestedId);
      }
      rememberAlias(created.id, actualKey);
      if (parentKey !== undefined) rememberAlias(parentPublic, parentKey);
      if (metadata !== undefined) {
        ov.metadata = metadata;
        try {
          await ctx.sessions.update(actualKey, { metadata });
        } catch {
          /* the overlay still reports the metadata */
        }
      }
      if (permissions !== undefined) ov.permissions = permissions;
      if (agent !== undefined) {
        ov.agent = agent;
        if (typeof ctx.sessions.setAgent === "function") {
          try {
            await ctx.sessions.setAgent(actualKey, agent);
          } catch {
            /* overlay keeps the selected agent */
          }
        }
      }
      if (modelRef !== undefined) {
        ov.model = modelRef;
        try {
          await ctx.sessions.setModel(actualKey, { providerID: modelRef.providerID, modelID: modelRef.id }, modelRef.variant);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.sendError(res, message.includes("unknown") ? 404 : 400, V2_ERROR_TAGS.invalidRequest, message);
          return true;
        }
      }
      const data = serializeManaged(managed, actualKey);
      const sessionID = data.id;
      emit(
        created.directory,
        "session.created",
        {
          sessionID,
          projectID: data.projectID,
          location: { directory: created.directory },
          subpath: subpathOf(created.directory),
          slug: created.id.replace(/^ses_/, "").slice(0, 24) || sessionID.slice(4, 24),
          version: ctx.v2Version,
          ...(data.parentID !== undefined ? { parentID: data.parentID } : {}),
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.agent !== undefined ? { agent: data.agent } : {}),
          ...(data.model !== undefined ? { model: data.model } : {}),
          ...(data.metadata !== undefined ? { metadata: data.metadata } : {}),
          ...(data.permissions !== undefined ? { permissions: data.permissions } : {}),
        },
        { durable: true, aggregateID: sessionID },
      );
      ctx.sendJson(res, 200, { data });
      return true;
    }

    // --- GET /api/session/active ---
    if (path === "/api/session/active" && M === "GET") {
      const data: Record<string, { type: "running" }> = {};
      try {
        for (const [id, status] of Object.entries(ctx.sessions.statuses())) {
          if (status.type !== "idle") data[toV2SessionId(id)] = { type: "running" };
        }
      } catch {
        /* empty active set */
      }
      ctx.sendJson(res, 200, { data });
      return true;
    }

    const match = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(path);
    if (match === null) return false;
    const rawSessionId = decodeSegment(match[1] ?? "");
    const subpath = match[2] ?? "";

    // Track C owns permission/form sub-routes even though they live under
    // /api/session/:id; leave them for routes-interactive.
    if (subpath === "/permission" || subpath.startsWith("/permission/") || subpath === "/form" || subpath.startsWith("/form/")) {
      return false;
    }

    // --- session detail ---
    if (subpath === "") {
      if (M === "GET") {
        const resolved = requireSession(res, rawSessionId);
        if (resolved === undefined) return true;
        ctx.sendJson(res, 200, { data: serializeManaged(resolved.managed, resolved.key) });
        return true;
      }
      if (M === "PATCH") {
        const resolved = requireSession(res, rawSessionId);
        if (resolved === undefined) return true;
        const body = await readBody(req);
        if (body === undefined) {
          badBody(res);
          return true;
        }
        const managed = resolved.managed;
        const key = resolved.key;
        const ov = ensureOverlay(managed, key);
        const oldTitle = ov.title ?? managed.info.title;
        const oldArchived = ov.archived !== undefined ? ov.archived : managed.info.time?.archived;
        const oldArchivedFlag = oldArchived !== undefined && oldArchived !== null && oldArchived > 0;
        const oldMetadata = ov.metadata === null ? {} : ov.metadata ?? managed.info.metadata ?? {};

        const patch: {
          title?: string;
          archived?: number;
          metadata?: Record<string, unknown>;
        } = {};
        let newTitle: string | undefined;
        if (typeof body.title === "string" && body.title.trim() !== "") {
          newTitle = body.title;
          patch.title = body.title;
          ov.title = body.title;
        } else if (body.title !== undefined && body.title !== null && typeof body.title !== "string") {
          badBody(res, "title must be a string or null");
          return true;
        }

        let archiveChange: "archived" | "unarchived" | undefined;
        let archivedBool: boolean | undefined;
        if (typeof body.archived === "boolean") {
          archivedBool = body.archived;
        } else if (body.archived !== undefined && body.archived !== null) {
          badBody(res, "archived must be a boolean or null");
          return true;
        } else if (body.archived === undefined && isRecord(body.time)) {
          const legacy = body.time.archived;
          if (typeof legacy === "number") archivedBool = legacy > 0;
          else if (legacy === null) archivedBool = false;
        }
        if (archivedBool !== undefined) {
          if (archivedBool) {
            const now = Date.now();
            patch.archived = now;
            ov.archived = now;
            if (!oldArchivedFlag) archiveChange = "archived";
          } else {
            patch.archived = 0;
            ov.archived = null;
            if (oldArchivedFlag) archiveChange = "unarchived";
          }
        }

        let metadataChanged = false;
        let nextMetadata: Json | undefined;
        if (body.metadata !== undefined) {
          if (body.metadata === null) {
            nextMetadata = {};
            ov.metadata = null;
            patch.metadata = {};
            metadataChanged = JSON.stringify(oldMetadata) !== "{}";
          } else if (isRecord(body.metadata)) {
            nextMetadata = { ...oldMetadata, ...body.metadata };
            ov.metadata = nextMetadata;
            patch.metadata = nextMetadata;
            metadataChanged = JSON.stringify(oldMetadata) !== JSON.stringify(nextMetadata);
          } else {
            badBody(res, "metadata must be an object or null");
            return true;
          }
        }

        if (body.permissions !== undefined) {
          if (body.permissions === null) delete ov.permissions;
          else if (Array.isArray(body.permissions)) ov.permissions = body.permissions;
          else {
            badBody(res, "permissions must be an array or null");
            return true;
          }
        }

        try {
          await ctx.sessions.update(key, patch);
        } catch (err) {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, err instanceof Error ? err.message : String(err));
          return true;
        }

        const directory = managed.info.directory;
        const sessionID = publicSessionId(managed, key);
        if (newTitle !== undefined && newTitle !== oldTitle) {
          emit(directory, "session.renamed", { sessionID, title: newTitle }, { durable: true, aggregateID: sessionID });
        }
        if (archiveChange !== undefined) {
          emit(directory, `session.${archiveChange}`, { sessionID }, { durable: true, aggregateID: sessionID });
        }
        if (metadataChanged && nextMetadata !== undefined) {
          emit(
            directory,
            "session.metadata.updated",
            { sessionID, metadata: nextMetadata },
            { durable: true, aggregateID: sessionID },
          );
        }
        ctx.sendEmpty(res, 204);
        return true;
      }
      if (M === "DELETE") {
        const resolved = requireSession(res, rawSessionId);
        if (resolved === undefined) return true;
        try {
          const removed = await ctx.sessions.remove(resolved.key);
          if (!removed) {
            ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `session not found: ${rawSessionId}`);
            return true;
          }
        } catch (err) {
          ctx.sendError(res, 500, V2_ERROR_TAGS.unknown, err instanceof Error ? err.message : String(err));
          return true;
        }
        const sessionID = publicSessionId(resolved.managed, resolved.key);
        const ovKey = overlayKey(resolved.managed, resolved.key);
        overlays.delete(ovKey);
        inbox.delete(ovKey);
        for (const [alias, target] of [...aliases]) {
          if (target === resolved.key) aliases.delete(alias);
        }
        emit(resolved.managed.info.directory, "session.deleted", { sessionID }, { durable: true, version: 2, aggregateID: sessionID });
        // session.deleted is the aggregate's final event — reclaim its counter
        // so a future session with the same id starts at seq 1 again.
        ctx.durableSeq.release(sessionID);
        ctx.sendEmpty(res, 204);
        return true;
      }
      return false;
    }

    // --- GET /api/session/:id/message ---
    if (subpath === "/message" && M === "GET") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const cursorRaw = url.searchParams.get("cursor");
      let state: MessageListState;
      if (cursorRaw !== null && cursorRaw !== "") {
        const decoded = decodeCursorState(cursorRaw);
        if (decoded === undefined || decoded.k !== "m") {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "invalid cursor");
          return true;
        }
        state = decoded;
      } else {
        const limitParsed = parseLimit(url.searchParams.get("limit"), 50);
        if (!limitParsed.ok) {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "limit must be a positive integer");
          return true;
        }
        const order = parseOrder(url.searchParams.get("order"));
        if (order === undefined) {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "order must be asc or desc");
          return true;
        }
        const typeRaw = url.searchParams.get("type");
        const type = typeRaw === null || typeRaw === "" ? undefined : typeRaw;
        if (type !== undefined && !ALLOWED_MESSAGE_TYPES.has(type)) {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, `unknown message type: ${type}`);
          return true;
        }
        state = { k: "m", o: 0, order, limit: limitParsed.value, type };
      }

      let mapped = (ctx.sessions.messages(resolved.key) ?? []).map((m) => toV2Message(m));
      if (state.type !== undefined) mapped = mapped.filter((m) => m.type === state.type);
      const ordered = state.order === "asc" ? mapped : [...mapped].reverse();
      const page = ordered.slice(state.o, state.o + state.limit);
      const previous =
        state.o > 0
          ? encodeCursorState({ ...state, o: Math.max(0, state.o - state.limit) } as CursorState)
          : null;
      const next =
        state.o + state.limit < ordered.length
          ? encodeCursorState({ ...state, o: state.o + state.limit } as CursorState)
          : null;
      ctx.sendJson(res, 200, { data: page, cursor: { previous, next } });
      return true;
    }

    const messageDetail = /^\/message\/([^/]+)$/.exec(subpath);
    if (messageDetail !== null && M === "GET") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const messageID = decodeSegment(messageDetail[1] ?? "");
      const found = (ctx.sessions.messages(resolved.key) ?? []).find(
        (m) => m.info.id === messageID || toV2MessageId(m.info.id) === messageID,
      );
      if (found === undefined) {
        ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `message not found: ${messageID}`);
        return true;
      }
      ctx.sendJson(res, 200, { data: toV2Message(found) });
      return true;
    }

    // --- POST /api/session/:id/prompt ---
    if (subpath === "/prompt" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      if (typeof body.text !== "string") {
        badBody(res, "text is required");
        return true;
      }
      const text = body.text;
      let messageID: string;
      if (body.id !== undefined && body.id !== null) {
        if (typeof body.id !== "string" || !/^msg_/.test(body.id)) {
          badBody(res, "id must match ^msg_");
          return true;
        }
        messageID = body.id;
      } else {
        messageID = genV2Id("msg");
      }
      const filesInput = validateStringArrayField(body, "files");
      const agentsInput = validateStringArrayField(body, "agents");
      const skillsInput = validateStringArrayField(body, "skills");
      if (filesInput === undefined || agentsInput === undefined || skillsInput === undefined) {
        badBody(res, "files/agents/skills must be arrays of valid attachments");
        return true;
      }
      let metadata: Json | undefined;
      if (body.metadata !== undefined && body.metadata !== null) {
        if (!isRecord(body.metadata)) {
          badBody(res, "metadata must be an object");
          return true;
        }
        metadata = body.metadata;
      }
      if (body.delivery !== undefined && body.delivery !== null && !validDelivery(body.delivery)) {
        badBody(res, "delivery must be steer or queue");
        return true;
      }
      const delivery: Delivery = validDelivery(body.delivery) ? body.delivery : "steer";
      if (body.resume !== undefined && body.resume !== null && typeof body.resume !== "boolean") {
        badBody(res, "resume must be a boolean or null");
        return true;
      }
      const noReply = body.resume === false;
      let modelRef: V2ModelRef | undefined;
      if (body.model !== undefined && body.model !== null) {
        modelRef = toV2ModelRef(body.model as ModelRefLike);
        if (modelRef === undefined) {
          badBody(res, "model must be { id, providerID }");
          return true;
        }
      }
      let agent: string | undefined;
      if (typeof body.agent === "string" && body.agent !== "") agent = body.agent;

      const filesResult = await resolvePromptFiles(filesInput, resolved.managed.info.directory);
      if (!filesResult.ok) {
        ctx.sendError(res, filesResult.status, filesResult.tag, filesResult.message);
        return true;
      }
      const responseFiles = filesInput.map((file, i) => responseFileAttachment(file, filesResult.resolved[i]));
      const responseAgentList = responseAgents(agentsInput);
      const responseSkillList = responseSkills(skillsInput);

      const ocModel = modelRef !== undefined ? { providerID: modelRef.providerID, modelID: modelRef.id } : undefined;
      try {
        await ctx.sessions.prompt(
          resolved.key,
          text,
          ocModel,
          noReply,
          messageID,
          modelRef?.variant,
          filesResult.resolved,
          agent,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("unknown session")) {
          ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, message);
        } else if (message.includes("busy")) {
          ctx.sendError(res, 409, "ConflictError", message);
        } else {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, message);
        }
        return true;
      }

      const sessionID = publicSessionId(resolved.managed, resolved.key);
      const payload: Json = { text };
      if (responseFiles.length > 0) payload.files = responseFiles;
      if (responseAgentList.length > 0) payload.agents = responseAgentList;
      if (responseSkillList.length > 0) payload.skills = responseSkillList;
      if (metadata !== undefined) payload.metadata = metadata;
      const item: V2InboxUser = {
        id: messageID,
        sessionID,
        time: { created: Date.now() },
        type: "user",
        payload: payload as V2InboxUser["payload"],
        delivery,
      };
      // Only a message Droid actually queued (or one parked by resume:false)
      // stays pending in the inbox. An idle-time prompt is taken into the turn
      // immediately, so its inbox lifecycle closes right away.
      const runtimeQueued =
        typeof ctx.sessions.steeredItems === "function" &&
        (ctx.sessions.steeredItems(resolved.key) ?? []).some((entry) => entry.id === messageID);
      const parked =
        typeof ctx.sessions.pendingDeliveries === "function" &&
        (ctx.sessions.pendingDeliveries(resolved.key) ?? []).some((entry) => entry.id === messageID);
      const queued = runtimeQueued || parked;
      if (queued) {
        const items = inboxFor(resolved.managed, resolved.key);
        if (!items.some((x) => x.id === messageID)) items.push(item as InboxUserItem);
      }
      emitInboxEnqueued(resolved.managed.info.directory, sessionID, item as InboxUserItem);
      if (!queued) emitInboxDelivered(resolved.managed.info.directory, sessionID, messageID);
      ctx.sendJson(res, 200, { data: item });
      return true;
    }

    // --- POST /api/session/:id/fork ---
    if (subpath === "/fork" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      let before: string | undefined;
      if (body.before !== undefined && body.before !== null) {
        if (typeof body.before !== "string" || !/^msg_/.test(body.before)) {
          badBody(res, "before must be a message id (^msg_) or null");
          return true;
        }
        before = body.before;
      }
      const parentID = publicSessionId(resolved.managed, resolved.key);
      let child: OCSession;
      try {
        child = await ctx.sessions.fork(resolved.key, before);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = message.includes("unknown") || message.includes("not found") ? 404 : 400;
        ctx.sendError(res, status, V2_ERROR_TAGS.invalidRequest, message);
        return true;
      }

      let boundary: { type: "before" | "through"; messageID: string };
      if (before !== undefined) {
        boundary = { type: "before", messageID: before };
      } else {
        const parentMessages = ctx.sessions.messages(resolved.key) ?? [];
        const last = parentMessages.at(-1);
        boundary = {
          type: "through",
          messageID: last !== undefined ? toV2MessageId(last.info.id) : toV2MessageId(genV2Id("msg")),
        };
      }

      const childManaged =
        ctx.sessions.get(child.id) ?? { info: child, status: { type: "idle" as const }, model: undefined, dormant: true };
      const childKey = child.id !== "" ? child.id : genV2Id("ses");
      rememberAlias(child.id, childKey);
      const childOverlay = ensureOverlay(childManaged, childKey);
      childOverlay.fork = { sessionID: parentID, boundary };
      const data = serializeManaged(childManaged, childKey);
      emit(
        resolved.managed.info.directory,
        "session.forked",
        {
          sessionID: data.id,
          parentID,
          boundary: { type: boundary.type, messageID: toV2MessageId(boundary.messageID) },
        },
        { durable: true, version: 2, aggregateID: data.id },
      );
      ctx.sendJson(res, 200, { data });
      return true;
    }

    // --- POST /api/session/:id/compact ---
    if (subpath === "/compact" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      let itemID: string;
      if (body.id !== undefined && body.id !== null) {
        if (typeof body.id !== "string" || !/^msg_/.test(body.id)) {
          badBody(res, "id must match ^msg_");
          return true;
        }
        itemID = body.id;
      } else {
        itemID = genV2Id("msg");
      }
      if (body.delivery !== undefined && body.delivery !== null && !validDelivery(body.delivery)) {
        badBody(res, "delivery must be steer or queue");
        return true;
      }
      const delivery: Delivery = validDelivery(body.delivery) ? body.delivery : "steer";
      let modelRef: V2ModelRef | undefined;
      if (body.model !== undefined && body.model !== null) {
        modelRef = toV2ModelRef(body.model as ModelRefLike);
        if (modelRef === undefined) {
          badBody(res, "model must be { id, providerID }");
          return true;
        }
      }
      const sessionID = publicSessionId(resolved.managed, resolved.key);
      const directory = resolved.managed.info.directory;
      emit(
        directory,
        "session.compaction.started",
        { sessionID, reason: "manual", inputID: itemID },
        { durable: true, aggregateID: sessionID },
      );
      try {
        await ctx.sessions.compact(
          resolved.key,
          modelRef !== undefined ? { providerID: modelRef.providerID, modelID: modelRef.id } : undefined,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const busy = message.includes("busy");
        emit(
          directory,
          "session.compaction.failed",
          { sessionID, reason: "manual", error: { type: "error", message } },
          { durable: true, aggregateID: sessionID },
        );
        if (busy) ctx.sendError(res, 409, "ConflictError", message);
        else ctx.sendError(res, 500, V2_ERROR_TAGS.unknown, message);
        return true;
      }
      const item: InboxCompactionItem = {
        id: itemID,
        sessionID,
        time: { created: Date.now() },
        type: "compaction",
        payload: {},
        delivery,
      };
      // The compaction already finished above, so the item never waits in the
      // queue: enqueue and deliver it in one go.
      emitInboxEnqueued(directory, sessionID, item);
      emitInboxDelivered(directory, sessionID, itemID);
      emit(
        directory,
        "session.compaction.ended",
        { sessionID, reason: "manual", text: "" },
        { durable: true, aggregateID: sessionID },
      );
      ctx.sendJson(res, 200, { data: item });
      return true;
    }

    // --- POST /api/session/:id/interrupt ---
    if (subpath === "/interrupt" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      // OpenAPI: resume=true continues with pending steer input after the
      // interrupt; the default drops it. Anything else is a bad request.
      const resumeRaw = url.searchParams.get("resume");
      if (resumeRaw !== null && resumeRaw !== "true" && resumeRaw !== "false") {
        ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "resume must be true or false");
        return true;
      }
      const resume = resumeRaw === "true";
      const pending = [...inboxFor(resolved.managed, resolved.key)];
      let interrupted = false;
      try {
        interrupted = Boolean(await ctx.sessions.abort(resolved.key, { resume }));
      } catch (err) {
        ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, err instanceof Error ? err.message : String(err));
        return true;
      }
      if (interrupted && !resume) {
        const items = inbox.get(overlayKey(resolved.managed, resolved.key)) ?? [];
        const sessionID = publicSessionId(resolved.managed, resolved.key);
        for (const entry of pending) {
          const at = items.findIndex((item) => item.id === entry.id);
          if (at < 0) continue;
          items.splice(at, 1);
          emitInboxCancelled(resolved.managed.info.directory, sessionID, entry.id);
        }
      }
      ctx.sendJson(res, 200, { interrupted });
      return true;
    }

    // --- POST /api/session/:id/agent ---
    if (subpath === "/agent" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      if (typeof body.agent !== "string" || body.agent === "") {
        badBody(res, "agent is required");
        return true;
      }
      const setAgent = ctx.sessions.setAgent;
      if (typeof setAgent !== "function") {
        ctx.sendError(
          res,
          501,
          V2_ERROR_TAGS.notImplemented,
          "agent switching is not supported: SessionManager does not expose setAgent",
        );
        return true;
      }
      const key = resolved.key;
      const managed = resolved.managed;
      const ov = getOverlay(managed, key);
      const previous =
        ov?.agent ??
        managed.agentMode ??
        (typeof ctx.sessions.getSessionAgent === "function" ? ctx.sessions.getSessionAgent(key) : undefined);
      try {
        await setAgent.call(ctx.sessions, key, body.agent);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.sendError(res, message.includes("unknown session") ? 404 : 400, V2_ERROR_TAGS.invalidRequest, message);
        return true;
      }
      ensureOverlay(managed, key).agent = body.agent;
      const sessionID = publicSessionId(managed, key);
      emit(
        managed.info.directory,
        "session.agent.selected",
        {
          sessionID,
          agent: body.agent,
          ...(previous !== undefined && previous !== "" ? { previous } : {}),
        },
        { durable: true, aggregateID: sessionID },
      );
      ctx.sendEmpty(res, 204);
      return true;
    }

    // --- POST /api/session/:id/model (and GET extension) ---
    if (subpath === "/model") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      if (M === "GET") {
        const ov = getOverlay(resolved.managed, resolved.key);
        const model = toV2ModelRef(ov?.model ?? resolved.managed.model) ?? null;
        ctx.sendJson(res, 200, { data: model });
        return true;
      }
      if (M !== "POST") return false;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      const model = toV2ModelRef(body.model as ModelRefLike);
      if (model === undefined) {
        badBody(res, "model must be { id, providerID, variant? }");
        return true;
      }
      const key = resolved.key;
      const managed = resolved.managed;
      const previous = toV2ModelRef(getOverlay(managed, key)?.model ?? managed.model);
      try {
        await ctx.sessions.setModel(key, { providerID: model.providerID, modelID: model.id }, model.variant);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.sendError(res, message.includes("unknown session") ? 404 : 400, V2_ERROR_TAGS.invalidRequest, message);
        return true;
      }
      ensureOverlay(managed, key).model = model;
      const sessionID = publicSessionId(managed, key);
      emit(
        managed.info.directory,
        "session.model.selected",
        {
          sessionID,
          model,
          ...(previous !== undefined ? { previous } : {}),
        },
        { durable: true, aggregateID: sessionID },
      );
      ctx.sendEmpty(res, 204);
      return true;
    }

    // --- POST /api/session/:id/view ---
    if (subpath === "/view" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      if (typeof body.idle !== "number" || !Number.isFinite(body.idle)) {
        badBody(res, "idle must be a number");
        return true;
      }
      const key = resolved.key;
      const managed = resolved.managed;
      ensureOverlay(managed, key).viewed = Date.now();
      const sessionID = publicSessionId(managed, key);
      emit(
        managed.info.directory,
        "session.viewed",
        { sessionID, idle: body.idle },
        { durable: true, aggregateID: sessionID },
      );
      ctx.sendEmpty(res, 204);
      return true;
    }

    // --- GET /api/session/:id/inbox ---
    if (subpath === "/inbox" && M === "GET") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      ctx.sendJson(res, 200, { data: inboxFor(resolved.managed, resolved.key) });
      return true;
    }

    const inboxItemMatch = /^\/inbox\/([^/]+)$/.exec(subpath);
    if (inboxItemMatch !== null) {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const inboxID = decodeSegment(inboxItemMatch[1] ?? "");
      const items = inboxFor(resolved.managed, resolved.key);
      const index = items.findIndex((item) => item.id === inboxID);
      if (M === "PATCH") {
        const body = await readBody(req);
        if (body === undefined) {
          badBody(res);
          return true;
        }
        if (!validDelivery(body.delivery)) {
          badBody(res, "delivery must be steer or queue");
          return true;
        }
        if (index < 0) {
          ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `inbox item not found: ${inboxID}`);
          return true;
        }
        items[index]!.delivery = body.delivery;
        const sessionID = publicSessionId(resolved.managed, resolved.key);
        emit(
          resolved.managed.info.directory,
          "session.inbox.delivery.changed",
          { sessionID, inboxID, delivery: body.delivery },
          { durable: true, aggregateID: sessionID },
        );
        ctx.sendEmpty(res, 204);
        return true;
      }
      if (M === "DELETE") {
        if (index >= 0) {
          items.splice(index, 1);
          // Also drop the entry from the SessionManager's live steer queue when
          // it is the same message (best effort — Droid may already have it),
          // and from the parked resume:false list.
          if (typeof ctx.sessions.cancelSteer === "function") ctx.sessions.cancelSteer(resolved.key, inboxID);
          if (typeof ctx.sessions.cancelPendingDelivery === "function") ctx.sessions.cancelPendingDelivery(resolved.key, inboxID);
          const sessionID = publicSessionId(resolved.managed, resolved.key);
          emitInboxCancelled(resolved.managed.info.directory, sessionID, inboxID);
        }
        ctx.sendEmpty(res, 204);
        return true;
      }
      return false;
    }

    // --- POST /api/session/:id/command ---
    if (subpath === "/command" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      if (typeof body.name !== "string" || body.name === "") {
        badBody(res, "name is required");
        return true;
      }
      if (typeof body.text !== "string") {
        badBody(res, "text is required");
        return true;
      }
      if (body.delivery !== undefined && body.delivery !== null && !validDelivery(body.delivery)) {
        badBody(res, "delivery must be steer or queue");
        return true;
      }
      const filesInput = validateStringArrayField(body, "files");
      const agentsInput = validateStringArrayField(body, "agents");
      const skillsInput = validateStringArrayField(body, "skills");
      if (filesInput === undefined || agentsInput === undefined || skillsInput === undefined) {
        badBody(res, "files/agents/skills must be arrays of valid attachments");
        return true;
      }
      const name = body.name.replace(/^\//, "");
      if (name === "compact") {
        try {
          await ctx.sessions.compact(resolved.key);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.sendError(res, message.includes("busy") ? 409 : 400, message.includes("busy") ? "ConflictError" : V2_ERROR_TAGS.invalidRequest, message);
          return true;
        }
        ctx.sendEmpty(res, 204);
        return true;
      }
      const filesResult = await resolvePromptFiles(filesInput, resolved.managed.info.directory);
      if (!filesResult.ok) {
        ctx.sendError(res, filesResult.status, filesResult.tag, filesResult.message);
        return true;
      }
      const commandText = `/${name}${body.text.trim() === "" ? "" : ` ${body.text}`}`;
      const messageID = genV2Id("msg");
      try {
        await ctx.sessions.prompt(
          resolved.key,
          commandText,
          undefined,
          false,
          messageID,
          undefined,
          filesResult.resolved,
          undefined,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const busy = message.includes("busy");
        ctx.sendError(
          res,
          busy ? 409 : message.includes("unknown") ? 404 : 400,
          busy ? "ConflictError" : message.includes("unknown") ? V2_ERROR_TAGS.notFound : V2_ERROR_TAGS.invalidRequest,
          message,
        );
        return true;
      }
      ctx.sendEmpty(res, 204);
      return true;
    }

    // --- POST /api/session/:id/move ---
    if (subpath === "/move" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      if (typeof body.directory !== "string" || body.directory === "") {
        badBody(res, "directory is required");
        return true;
      }
      ctx.sendError(
        res,
        501,
        V2_ERROR_TAGS.notImplemented,
        "moving sessions between directories is not supported by this connector (start a new session in the target directory or fork)",
      );
      return true;
    }

    // --- POST /api/session/:id/synthetic ---
    if (subpath === "/synthetic" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      if (typeof body.text !== "string") {
        badBody(res, "text is required");
        return true;
      }
      let itemID: string;
      if (body.id !== undefined && body.id !== null) {
        if (typeof body.id !== "string" || !/^msg_/.test(body.id)) {
          badBody(res, "id must match ^msg_");
          return true;
        }
        itemID = body.id;
      } else {
        itemID = genV2Id("msg");
      }
      if (body.delivery !== undefined && body.delivery !== null && !validDelivery(body.delivery)) {
        badBody(res, "delivery must be steer or queue");
        return true;
      }
      const delivery: Delivery = validDelivery(body.delivery) ? body.delivery : "steer";
      const payload: Json = { text: body.text };
      if (typeof body.description === "string") payload.description = body.description;
      if (isRecord(body.metadata)) payload.metadata = body.metadata;
      const sessionID = publicSessionId(resolved.managed, resolved.key);
      const item: InboxSyntheticItem = {
        id: itemID,
        sessionID,
        time: { created: Date.now() },
        type: "synthetic",
        payload,
        delivery,
      };
      const items = inboxFor(resolved.managed, resolved.key);
      if (!items.some((x) => x.id === itemID)) items.push(item);
      emitInboxEnqueued(resolved.managed.info.directory, sessionID, item);
      ctx.sendJson(res, 200, { data: item });
      return true;
    }

    // --- PUT /api/session/:id/environment ---
    if (subpath === "/environment" && M === "PUT") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const body = await readBody(req);
      if (body === undefined) {
        badBody(res);
        return true;
      }
      if (!isRecord(body.variables)) {
        badBody(res, "variables is required");
        return true;
      }
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.variables)) {
        if (typeof v === "string") env[k] = v;
      }
      ensureOverlay(resolved.managed, resolved.key).environment = env;
      ctx.sendEmpty(res, 204);
      return true;
    }

    // --- GET /api/session/:id/context / diff / todo / status ---
    if (subpath === "/context" && M === "GET") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      const data = (ctx.sessions.messages(resolved.key) ?? []).map((m) => toV2Message(m));
      ctx.sendJson(res, 200, { data });
      return true;
    }
    if (subpath === "/diff" && M === "GET") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      ctx.sendJson(res, 200, { data: [] });
      return true;
    }
    if (subpath === "/todo" && M === "GET") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      ctx.sendJson(res, 200, { data: ctx.sessions.todos(resolved.key) ?? [] });
      return true;
    }
    if (subpath === "/status" && M === "GET") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      ctx.sendJson(res, 200, { data: resolved.managed.status ?? { type: "idle" } });
      return true;
    }

    // --- explicit 501 for known-but-unsupported session capabilities ---
    if (subpath.startsWith("/revert")) {
      ctx.sendError(
        res,
        501,
        V2_ERROR_TAGS.notImplemented,
        "session revert is not supported by the Droid adapter; fork from an earlier message instead",
      );
      return true;
    }
    if (subpath === "/shell" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      ctx.sendError(res, 501, V2_ERROR_TAGS.notImplemented, "session shell execution is not supported by this connector");
      return true;
    }
    if (subpath === "/background" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      ctx.sendError(res, 501, V2_ERROR_TAGS.notImplemented, "background session execution is not supported by this connector");
      return true;
    }
    if (subpath === "/generate" && M === "POST") {
      const resolved = requireSession(res, rawSessionId);
      if (resolved === undefined) return true;
      ctx.sendError(res, 501, V2_ERROR_TAGS.notImplemented, "one-shot session generation is not supported by this connector");
      return true;
    }

    return false;
  };

  return sub;
}

/** Convenience alias matching the module naming in ARCHITECTURE.md. */
export const createSessionRouter = createSessionRoutes;
