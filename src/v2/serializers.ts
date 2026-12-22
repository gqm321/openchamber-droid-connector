/**
 * Strict OpenCode 2.6.6 serializers for Track A.
 *
 * Every function here intentionally builds a brand-new object containing only
 * the properties allowed by the matching OpenAPI component schema. Rust (Rune)
 * deserializes these objects with `deny_unknown_fields`, so spreading legacy
 * adapter records into a response is never safe.
 *
 * The legacy Droid session UUIDs are mapped deterministically to `^ses` ids:
 *   - a UUID maps to `ses_<uuid without dashes>` (inverse: hyphenate),
 *   - an arbitrary legacy id maps to `ses_x_<base64url(utf8)>`,
 *   - an id already starting with `ses` is returned unchanged.
 * The mapping is stable across calls and processes and is reversible without
 * process-local state.
 */

import { randomUUID } from "node:crypto";
import type {
  OCAssistantMessage,
  OCMessageWithParts,
  OCModelRef,
  OCPart,
  OCSession,
} from "../types.js";
import type {
  V2AgentInfo,
  V2AssistantMessageInfo,
  V2Catalog,
  V2CatalogModel,
  V2ModelInfo,
  V2ModelRef,
  V2ProviderInfo,
  V2SessionInfo,
  V2SessionTime,
  V2StructuredError,
  V2TokenUsage,
  V2ToolContent,
  V2ToolContentBlock,
  V2UserMessageInfo,
} from "./types.js";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// ---------------------------------------------------------------------
// Stable session / message id helpers
// ---------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX32_RE = /^[0-9a-f]{32}$/i;
const V2_UUID_RE = /^ses_([0-9a-f]{32})$/i;
const V2_ENCODED_RE = /^ses_x_(.*)$/;

/** Map a legacy Droid UUID / arbitrary id to a `^ses` OpenCode session id. */
export function toV2SessionId(id: string): string {
  if (typeof id !== "string" || id === "") return `ses_x_${Buffer.from("", "utf8").toString("base64url")}`;
  if (id.startsWith("ses")) return id;
  if (UUID_RE.test(id)) return `ses_${id.replaceAll("-", "").toLowerCase()}`;
  if (HEX32_RE.test(id)) return `ses_${id.toLowerCase()}`;
  return `ses_x_${Buffer.from(id, "utf8").toString("base64url")}`;
}

/** Inverse of {@link toV2SessionId}; returns the input when it is not one of ours. */
export function fromV2SessionId(id: string): string {
  if (typeof id !== "string") return id;
  const encoded = V2_ENCODED_RE.exec(id);
  if (encoded !== null) {
    try {
      return Buffer.from(encoded[1] ?? "", "base64url").toString("utf8");
    } catch {
      return id;
    }
  }
  const m = V2_UUID_RE.exec(id);
  if (m !== null) {
    const h = (m[1] ?? "").toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return id;
}

export const mapSessionIdToV2 = toV2SessionId;
export const mapDroidSessionIdToV2 = toV2SessionId;
export const mapV2SessionIdToDroid = fromV2SessionId;
export const mapSessionIdToLegacy = fromV2SessionId;
export const mapV2ToLegacySessionId = fromV2SessionId;

/** Ensure a message id matches the `^msg_` schema pattern. */
export function toV2MessageId(id: string): string {
  if (typeof id === "string" && id.startsWith("msg_")) return id;
  if (typeof id === "string" && UUID_RE.test(id)) {
    return `msg_${id.replaceAll("-", "").toLowerCase()}`;
  }
  if (typeof id === "string" && id !== "") {
    if (/^[A-Za-z0-9_-]+$/.test(id)) return `msg_${id}`;
    return `msg_x_${Buffer.from(id, "utf8").toString("base64url")}`;
  }
  return `msg_${randomUUID().replaceAll("-", "")}`;
}

export function subpathOf(directory: string): string {
  return directory.replace(/^\/+/, "");
}

// ---------------------------------------------------------------------
// Model ref helper
// ---------------------------------------------------------------------

export interface ModelRefLike {
  id?: unknown;
  modelID?: unknown;
  providerID?: unknown;
  variant?: unknown;
}

/** Convert any legacy/v2 model reference to a strict `Model.Ref`, or undefined. */
export function toV2ModelRef(ref: ModelRefLike | OCModelRef | undefined): V2ModelRef | undefined {
  if (!isRecord(ref)) return undefined;
  const id = str(ref.id) ?? str(ref.modelID);
  const providerID = str(ref.providerID);
  if (id === undefined || id === "" || providerID === undefined || providerID === "") return undefined;
  const variant = str(ref.variant);
  return {
    id,
    providerID,
    ...(variant !== undefined && variant !== "" ? { variant } : {}),
  };
}

/** Convert a strict `Model.Ref` back to the adapter's internal ref shape. */
export function toOCModelRef(ref: V2ModelRef): OCModelRef {
  return { providerID: ref.providerID, modelID: ref.id };
}

function tokenUsageOf(value: unknown): V2TokenUsage {
  if (!isRecord(value)) return zeroTokens();
  const cache = isRecord(value.cache) ? value.cache : {};
  return {
    input: num(value.input),
    output: num(value.output),
    reasoning: num(value.reasoning),
    cache: { read: num(cache.read), write: num(cache.write) },
  };
}

function zeroTokens(): V2TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

// ---------------------------------------------------------------------
// Session.Info
// ---------------------------------------------------------------------

export interface ToV2SessionOptions {
  id?: string | undefined;
  projectID?: string | undefined;
  agent?: string | undefined;
  model?: ModelRefLike | OCModelRef | undefined;
  cost?: number | undefined;
  tokens?: V2TokenUsage | undefined;
  time?: Partial<V2SessionTime> | undefined;
  viewed?: number | undefined;
  archived?: number | null | undefined;
  busy?: number | undefined;
  idle?: number | undefined;
  title?: string | undefined;
  subpath?: string | undefined;
  metadata?: Json | null | undefined;
  permissions?: unknown[] | undefined;
  fork?: { sessionID: string; boundary: { type: "before" | "through"; messageID: string } } | undefined;
  outcome?: "succeeded" | "failed" | "interrupted" | undefined;
  revert?: Json | undefined;
  location?: { directory: string } | undefined;
}

/** Serialize an `OCSession` into strict OpenAPI `Session.Info`. */
export function toV2Session(info: OCSession, opts: ToV2SessionOptions = {}): V2SessionInfo {
  const created = num(info.time?.created);
  const updated = num(info.time?.updated, created);
  const time: V2SessionTime = { created, updated };
  if (opts.time?.created !== undefined) time.created = num(opts.time.created, created);
  if (opts.time?.updated !== undefined) time.updated = num(opts.time.updated, updated);
  const busy = opts.busy ?? opts.time?.busy;
  const idle = opts.idle ?? opts.time?.idle;
  const viewed = opts.viewed ?? opts.time?.viewed;
  if (busy !== undefined) time.busy = num(busy);
  if (idle !== undefined) time.idle = num(idle);
  if (viewed !== undefined) time.viewed = num(viewed);
  if (opts.archived === null) {
    // Explicitly unarchived: omit even if the legacy info still has a stale value.
  } else {
    const archived = opts.archived ?? opts.time?.archived ?? info.time?.archived;
    if (archived !== undefined) time.archived = num(archived);
  }

  const out: V2SessionInfo = {
    id: opts.id !== undefined ? toV2SessionId(opts.id) : toV2SessionId(info.id),
    projectID: opts.projectID ?? info.projectID,
    cost: num(opts.cost),
    tokens: opts.tokens !== undefined ? tokenUsageOf(opts.tokens) : zeroTokens(),
    time,
    location: { directory: opts.location?.directory ?? info.directory },
  };

  if (typeof info.parentID === "string" && info.parentID !== "") out.parentID = toV2SessionId(info.parentID);
  if (opts.fork !== undefined) {
    out.fork = {
      sessionID: toV2SessionId(opts.fork.sessionID),
      boundary: {
        type: opts.fork.boundary.type,
        messageID: toV2MessageId(opts.fork.boundary.messageID),
      },
    };
  }
  const agent = opts.agent ?? "build";
  if (agent !== "") out.agent = agent;
  const model = toV2ModelRef(opts.model);
  if (model !== undefined) out.model = model;
  if (opts.outcome !== undefined) out.outcome = opts.outcome;
  if (opts.title !== undefined) out.title = opts.title;
  else if (typeof info.title === "string") out.title = info.title;
  out.subpath = opts.subpath ?? subpathOf(info.directory);
  if (opts.metadata !== undefined && opts.metadata !== null) out.metadata = { ...opts.metadata };
  else if (opts.metadata === undefined && isRecord(info.metadata)) out.metadata = { ...info.metadata };
  if (Array.isArray(opts.permissions)) out.permissions = opts.permissions;
  if (isRecord(opts.revert)) out.revert = { ...opts.revert };
  return out;
}

// ---------------------------------------------------------------------
// Session.Message.Info
// ---------------------------------------------------------------------

function decodeDataUrl(url: string): { mime: string; base64: string } | undefined {
  const m = /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/s.exec(url);
  if (m === null) return undefined;
  const mime = m[1] || "application/octet-stream";
  const params = (m[2] ?? "").split(";").filter(Boolean);
  const payload = m[3] ?? "";
  try {
    if (params.includes("base64")) {
      const base64 = payload.replace(/\s+/g, "");
      // Validate by round-tripping; keep the original base64 text when valid.
      Buffer.from(base64, "base64");
      return { mime, base64 };
    }
    const bytes = Buffer.from(decodeURIComponent(payload), "utf8");
    return { mime, base64: bytes.toString("base64") };
  } catch {
    return undefined;
  }
}

function userFilesFromParts(parts: OCPart[]): Json[] {
  const files: Json[] = [];
  for (const part of parts) {
    if (part.type !== "file") continue;
    const mime = typeof part.mime === "string" && part.mime !== "" ? part.mime : "application/octet-stream";
    const parsed = part.url.startsWith("data:") ? decodeDataUrl(part.url) : undefined;
    const out: Json = {
      data: parsed?.base64 ?? "",
      mime: parsed?.mime ?? mime,
      source: parsed !== undefined ? { type: "inline" } : { type: "uri", uri: typeof part.url === "string" ? part.url : "" },
    };
    if (typeof part.filename === "string" && part.filename !== "") out.name = part.filename;
    files.push(out);
  }
  return files;
}

/** Serialize a user message into strict OpenAPI `Session.Message.User`. */
export function toV2UserMessage(info: OCMessageWithParts): V2UserMessageInfo {
  const hasCompaction = info.parts.some((p) => p.type === "compaction");
  const text = hasCompaction
    ? "/compact"
    : info.parts
        .filter((p): p is Extract<OCPart, { type: "text" }> => p.type === "text")
        .map((p) => p.text)
        .join("");
  const files = userFilesFromParts(info.parts);
  const out: V2UserMessageInfo = {
    id: toV2MessageId(info.info.id),
    time: { created: num(info.info.time?.created) },
    type: "user",
    text,
  };
  if (files.length > 0) out.files = files;
  const meta = (info.info as unknown as { metadata?: unknown }).metadata;
  if (isRecord(meta)) out.metadata = { ...meta };
  return out;
}

function asObject(value: unknown): Json {
  return isRecord(value) ? value : {};
}

function errorStateMessage(st: Extract<Extract<OCPart, { type: "tool" }>["state"], { status: "error" }>): string {
  return typeof st.error === "string" ? st.error : String(st.error ?? "");
}

/**
 * Serialize a tool part into strict `Session.Message.Assistant.Tool`.
 * Legacy extra properties (`callID`, `tool`) are deliberately dropped.
 */
export function toV2ToolContent(
  part: Extract<OCPart, { type: "tool" }>,
  fallbackCreated: number,
): V2ToolContent {
  const st = part.state;
  const baseTime = num(fallbackCreated);
  const time: { created: number; ran?: number; completed?: number } = { created: baseTime };
  let state: Record<string, unknown>;

  if (st.status === "pending") {
    state = { status: "streaming", input: typeof st.raw === "string" ? st.raw : "" };
  } else {
    const stTime = (st as { time?: { start?: unknown; end?: unknown } }).time;
    const start = num(stTime?.start, baseTime);
    const end = num(stTime?.end, start);
    time.created = start;
    if (st.status === "running") {
      time.ran = start;
      state = {
        status: "running",
        input: asObject(st.input),
        metadata: asObject(st.metadata),
      };
    } else if (st.status === "completed") {
      time.ran = start;
      time.completed = end;
      const output = typeof st.output === "string" ? st.output : String(st.output ?? "");
      const content: V2ToolContentBlock[] = [{ type: "text", text: output }];
      state = {
        status: "completed",
        input: asObject(st.input),
        content,
        metadata: asObject(st.metadata),
      };
    } else {
      time.ran = start;
      time.completed = end;
      state = {
        status: "error",
        input: asObject(st.input),
        error: { type: "error", message: errorStateMessage(st) },
        metadata: asObject(st.metadata),
      };
    }
  }

  return {
    type: "tool",
    id: typeof part.callID === "string" ? part.callID : "",
    name: typeof part.tool === "string" ? part.tool : "",
    executed: false,
    state,
    time,
  } as V2ToolContent;
}

const FINISH_VALUES = new Set(["stop", "length", "tool-calls", "content-filter", "error", "unknown"]);

/** Serialize an assistant message into strict OpenAPI `Session.Message.Assistant`. */
export function toV2AssistantMessage(info: OCMessageWithParts): V2AssistantMessageInfo {
  const i = info.info as OCAssistantMessage;
  const created = num(i.time?.created);
  const time: V2AssistantMessageInfo["time"] = { created };
  if (i.time?.completed !== undefined) time.completed = num(i.time.completed, created);

  const content: Json[] = [];
  for (const part of info.parts) {
    if (part.type === "text") {
      content.push({ type: "text", text: typeof part.text === "string" ? part.text : "" });
    } else if (part.type === "reasoning") {
      const reasoning: Json = { type: "reasoning", text: typeof part.text === "string" ? part.text : "" };
      const partTime = part.time as { start?: unknown; end?: unknown } | undefined;
      if (partTime !== undefined && partTime.start !== undefined) {
        reasoning.time = {
          created: num(partTime.start),
          ...(partTime.end !== undefined ? { completed: num(partTime.end) } : {}),
        };
      }
      content.push(reasoning);
    } else if (part.type === "tool") {
      content.push(toV2ToolContent(part, created) as unknown as Json);
    }
  }

  const out: V2AssistantMessageInfo & { metadata?: Json } = {
    id: toV2MessageId(i.id),
    time,
    type: "assistant",
    agent: typeof i.mode === "string" && i.mode !== "" ? i.mode : "build",
    model: {
      id: typeof i.modelID === "string" && i.modelID !== "" ? i.modelID : "unknown",
      providerID: typeof i.providerID === "string" && i.providerID !== "" ? i.providerID : "droid",
    },
    content,
  };

  if (i.finish !== undefined) {
    const finish = FINISH_VALUES.has(i.finish) ? i.finish : "unknown";
    out.finish = finish;
  }
  if (typeof i.cost === "number" && Number.isFinite(i.cost)) out.cost = i.cost;
  if (isRecord(i.tokens)) out.tokens = tokenUsageOf(i.tokens);
  if (isRecord(i.error)) {
    // OpenAPI 2.6.6 uses Session.StructuredError ({ type, message, … }).
    const errorData: Json = isRecord(i.error.data) ? i.error.data : {};
    const structured: V2StructuredError = {
      type: str(i.error.name) ?? "Error",
      message: str(errorData.message) ?? "",
    };
    if (typeof errorData.status === "number" && Number.isInteger(errorData.status) && errorData.status >= 100 && errorData.status <= 599) {
      structured.status = errorData.status;
    }
    if (typeof errorData.response === "string") structured.response = { body: errorData.response };
    if (typeof errorData.retryAfterMs === "number" && Number.isInteger(errorData.retryAfterMs) && errorData.retryAfterMs >= 0) {
      structured.retryAfterMs = errorData.retryAfterMs;
    }
    out.error = structured;
  }
  const meta = (i as unknown as { metadata?: unknown }).metadata;
  if (isRecord(meta)) out.metadata = { ...meta };
  return out;
}

/** Serialize any adapter message into strict `Session.Message.Info`. */
export function toV2Message(info: OCMessageWithParts): V2UserMessageInfo | V2AssistantMessageInfo {
  return info.info.role === "user" ? toV2UserMessage(info) : toV2AssistantMessage(info);
}

// ---------------------------------------------------------------------
// Provider.Info / Model.Info / Agent.Info
// ---------------------------------------------------------------------

export interface ToV2ProviderOptions {
  activation?: "auto" | "enabled" | "disabled" | undefined;
  package?: string | undefined;
}

/** Serialize a catalog provider into strict `Provider.Info` (package required). */
export function toV2Provider(provider: unknown, opts: ToV2ProviderOptions = {}): V2ProviderInfo {
  const p = isRecord(provider) ? provider : {};
  const id = str(p.id) ?? "";
  const activationRaw = str(p.activation);
  const activation =
    opts.activation ??
    (activationRaw === "auto" || activationRaw === "enabled" || activationRaw === "disabled" ? activationRaw : "enabled");
  const packageName =
    opts.package ??
    (typeof p.package === "string" && p.package !== "" ? p.package : "@factory/droid");
  const out: V2ProviderInfo = {
    id,
    name: str(p.name) ?? id,
    activation,
    package: packageName,
  };
  if (typeof p.canonical === "string") out.canonical = p.canonical;
  if (isRecord(p.compatibility)) out.compatibility = p.compatibility;
  if (isRecord(p.settings)) out.settings = p.settings;
  if (isRecord(p.headers)) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.headers)) if (typeof v === "string") headers[k] = v;
    out.headers = headers;
  }
  if (isRecord(p.body)) out.body = p.body;
  return out;
}

function modalitiesOf(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out = value.filter((v): v is string => typeof v === "string" && v !== "");
    return out.length > 0 ? out : ["text"];
  }
  if (isRecord(value)) {
    const out = Object.entries(value)
      .filter(([, on]) => on === true)
      .map(([name]) => name);
    return out.length > 0 ? out : ["text"];
  }
  return ["text"];
}

function costOf(value: unknown): { input: number; output: number; cache: { read: number; write: number } } {
  const c = isRecord(value) ? value : {};
  const cache = isRecord(c.cache) ? c.cache : {};
  return {
    input: num(c.input),
    output: num(c.output),
    cache: { read: num(cache.read), write: num(cache.write) },
  };
}

export interface ToV2ModelOptions {
  status?: "alpha" | "beta" | "deprecated" | "active" | undefined;
  enabled?: boolean | undefined;
  released?: number | undefined;
  type?: string | undefined;
  canonical?: string | undefined;
}

/** Serialize a catalog model into strict `Model.Info`. */
export function toV2Model(model: unknown, opts: ToV2ModelOptions = {}): V2ModelInfo {
  const m = isRecord(model) ? model : {};
  const id = str(m.id) ?? str(m.modelID) ?? "";
  const modelID = str(m.modelID) ?? id;
  const capabilities = isRecord(m.capabilities) ? m.capabilities : {};
  const rawVariants = m.variants;
  const variants: Array<{ id: string; settings?: Record<string, unknown> }> = [];
  if (Array.isArray(rawVariants)) {
    for (const item of rawVariants) {
      if (!isRecord(item)) continue;
      const vid = str(item.id);
      if (vid === undefined || vid === "") continue;
      const v: { id: string; settings?: Record<string, unknown> } = { id: vid };
      if (isRecord(item.settings)) v.settings = { ...item.settings };
      variants.push(v);
    }
  } else if (isRecord(rawVariants)) {
    for (const [vid, settings] of Object.entries(rawVariants)) {
      if (vid === "") continue;
      const v: { id: string; settings?: Record<string, unknown> } = { id: vid };
      if (isRecord(settings)) v.settings = { ...settings };
      variants.push(v);
    }
  }

  const rawCost = m.cost;
  const cost = Array.isArray(rawCost)
    ? rawCost.filter(isRecord).map((c) => costOf(c))
    : [costOf(rawCost)];
  const limit = isRecord(m.limit) ? m.limit : {};
  const time = isRecord(m.time) ? m.time : {};
  const statusRaw = str(m.status);
  const status =
    opts.status ??
    (statusRaw === "alpha" || statusRaw === "beta" || statusRaw === "deprecated" || statusRaw === "active"
      ? statusRaw
      : "active");

  const out: V2ModelInfo = {
    id,
    modelID,
    providerID: str(m.providerID) ?? "droid",
    name: str(m.name) ?? id,
    capabilities: {
      tools: true,
      input: modalitiesOf(capabilities.input),
      output: modalitiesOf(capabilities.output),
    },
    variants,
    time: { released: opts.released ?? num(time.released) },
    cost,
    status,
    enabled: opts.enabled ?? (typeof m.enabled === "boolean" ? m.enabled : true),
    limit: {
      context: Math.trunc(num(limit.context)),
      output: Math.trunc(num(limit.output)),
    },
  };
  return out;
}

/** Flatten the per-provider catalog model records into strict `Model.Info[]`. */
export function flattenModels(cat: V2Catalog): V2ModelInfo[] {
  const out: V2ModelInfo[] = [];
  for (const provider of cat.providers ?? []) {
    for (const model of Object.values(provider.models ?? {})) out.push(toV2Model(model));
  }
  return out;
}

export const flattenV2Models = flattenModels;

/** The model the agent actually runs, strictly serialized; undefined if unknown. */
export function defaultV2Model(cat: V2Catalog): V2ModelInfo | undefined {
  const lookup = (providerID: string, modelID: string): V2ModelInfo | undefined => {
    const provider = (cat.providers ?? []).find((p) => p.id === providerID);
    const model = provider?.models?.[modelID];
    return model !== undefined ? toV2Model(model) : undefined;
  };
  if (cat.default !== undefined) {
    const active = lookup(cat.default.providerID, cat.default.modelID);
    if (active !== undefined) return active;
  }
  for (const [providerID, modelID] of Object.entries(cat.defaults ?? {})) {
    const found = lookup(providerID, modelID);
    if (found !== undefined) return found;
  }
  return undefined;
}

export interface AgentInput {
  id?: unknown;
  name?: unknown;
  model?: unknown;
  request?: unknown;
  system?: unknown;
  instructions?: unknown;
  description?: unknown;
  mode?: unknown;
  hidden?: unknown;
  color?: unknown;
  steps?: unknown;
  permissions?: unknown;
  [key: string]: unknown;
}

/** Serialize an agent entry into strict `Agent.Info` (request/permissions required, no `options`). */
export function toV2Agent(agent: AgentInput | V2AgentInfo): V2AgentInfo {
  const src = agent as unknown as Json;
  const id = str(src.id) ?? str(src.name) ?? "";
  const name = str(src.name) ?? id;
  const req = isRecord(src.request) ? src.request : {};
  const headers: Record<string, string> = {};
  if (isRecord(req.headers)) {
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
  }
  const modeRaw = str(src.mode);
  const mode: "subagent" | "primary" | "all" =
    modeRaw === "subagent" || modeRaw === "primary" || modeRaw === "all" ? modeRaw : "primary";
  const out: V2AgentInfo & { steps?: number } = {
    id,
    name,
    request: {
      settings: isRecord(req.settings) ? { ...req.settings } : {},
      headers,
      body: isRecord(req.body) ? { ...req.body } : {},
    },
    mode,
    hidden: typeof src.hidden === "boolean" ? src.hidden : false,
    permissions: Array.isArray(src.permissions) ? src.permissions : [],
  };
  const model = toV2ModelRef(isRecord(src.model) ? src.model : undefined);
  if (model !== undefined) out.model = model;
  if (typeof src.system === "string") out.system = src.system;
  if (typeof src.description === "string") out.description = src.description;
  if (typeof src.color === "string") out.color = src.color;
  if (typeof src.steps === "number" && Number.isInteger(src.steps) && src.steps > 0) out.steps = src.steps;
  return out;
}
