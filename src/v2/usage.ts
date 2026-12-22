/**
 * Track D — session context usage assembly and Factory billing quota client.
 *
 * `buildContextUsage()` builds the strict 11-field `SessionContextUsage.Info`
 * from the session manager's messages/model catalog.
 *
 * `FactoryUsageClient` ports the billing/limits logic from
 * contrib/quota-patch/factory.js to TypeScript: reads FACTORY_API_KEY (then
 * the connector key file, then OpenCode's auth.json) without ever logging the
 * secret, fetches https://api.factory.ai/api/billing/limits, caches successful
 * responses for 60 seconds, and maps the usage windows to `UsageLimits.Info`.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { OCAssistantMessage, OCMessageWithParts } from "../types.js";
import {
  V2_ERROR_TAGS,
  type V2Context,
  type V2UsageLimits,
  type V2UsageMeter,
} from "./types.js";

export class UsageError extends Error {
  readonly status: number;
  readonly tag: string;

  constructor(status: number, tag: string, message: string) {
    super(message);
    this.name = "UsageError";
    this.status = status;
    this.tag = tag;
  }
}

export interface ContextUsageOptions {
  topItems?: number | undefined;
  includeText?: boolean | undefined;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)));
}

function signedInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)));
}

function wireSessionID(sessionID: string): string {
  return sessionID.startsWith("ses") ? sessionID : `ses_${sessionID.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

function wireMessageID(messageID: string): string {
  return messageID.startsWith("msg_") ? messageID : `msg_${messageID.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

interface TokenTotals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

function tokensOf(info: OCAssistantMessage): TokenTotals {
  const t = info.tokens;
  return {
    input: nonNegInt(t?.input),
    output: nonNegInt(t?.output),
    reasoning: nonNegInt(t?.reasoning),
    cacheRead: nonNegInt(t?.cache?.read),
    cacheWrite: nonNegInt(t?.cache?.write),
  };
}

function emptyTokens(): TokenTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

function addTokens(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    input: nonNegInt(a.input + b.input),
    output: nonNegInt(a.output + b.output),
    reasoning: nonNegInt(a.reasoning + b.reasoning),
    cacheRead: nonNegInt(a.cacheRead + b.cacheRead),
    cacheWrite: nonNegInt(a.cacheWrite + b.cacheWrite),
  };
}

function isAssistantMessage(msg: OCMessageWithParts): msg is OCMessageWithParts & { info: OCAssistantMessage } {
  return msg.info.role === "assistant";
}

function mediaBytes(url: string): number {
  const match = /^data:[^;,]*(?:;[^,]*)?;base64,(.*)$/s.exec(url);
  if (match !== null) {
    try {
      return Buffer.from(match[1] ?? "", "base64").length;
    } catch {
      return 0;
    }
  }
  if (url.startsWith("data:")) return Buffer.byteLength(url.slice(url.indexOf(",") + 1), "utf8");
  return 0;
}

/**
 * Assemble `SessionContextUsage.Info` (11 required top-level fields) for a
 * session, based on the latest assistant call's token counters and the model
 * catalog's context window limit.
 */
export async function buildContextUsage(
  ctx: V2Context,
  sessionID: string,
  opts: ContextUsageOptions = {},
) {
  // The client addresses the session by its public id; the manager stores it
  // under the adapter-internal id (a client-supplied id is an alias of it).
  const resolvedID = ctx.sessions.resolveAlias?.(sessionID) ?? sessionID;
  const managed = ctx.sessions.get(resolvedID);
  if (managed === undefined) {
    throw new UsageError(404, V2_ERROR_TAGS.notFound, `session not found: ${sessionID}`);
  }
  const messages = ctx.sessions.messages(resolvedID) ?? [];
  const topItems = Math.max(1, Math.min(50, Math.floor(opts.topItems ?? 12)));
  const includeText = opts.includeText === true;

  const assistants = messages.filter(isAssistantMessage);
  const latestAssistant = assistants.length > 0 ? assistants[assistants.length - 1] : undefined;
  const last = latestAssistant === undefined ? emptyTokens() : tokensOf(latestAssistant.info);

  let sessionTotals = emptyTokens();
  let misses = 0;
  let compactionCount = 0;
  let summaryCount = 0;
  const toolStats = new Map<string, { chars: number; text: string }>();
  const media: { count: number; bytes: number } = { count: 0, bytes: 0 };

  for (const message of messages) {
    if (isAssistantMessage(message)) {
      const t = tokensOf(message.info);
      sessionTotals = addTokens(sessionTotals, t);
      if (t.cacheRead === 0 && t.input > 0) misses++;
      if (message.info.summary === true) summaryCount++;
    }
    for (const part of message.parts) {
      if (part.type === "compaction") compactionCount++;
      if (part.type === "file") {
        media.count++;
        media.bytes += mediaBytes(part.url);
      }
      if (part.type === "tool") {
        let serialized = "";
        try {
          serialized = JSON.stringify(part.state);
        } catch {
          serialized = "";
        }
        const prev = toolStats.get(part.tool) ?? { chars: 0, text: "" };
        prev.chars += serialized.length;
        if (includeText) prev.text = prev.text === "" ? serialized : `${prev.text}\n${serialized}`;
        toolStats.set(part.tool, prev);
      }
    }
  }
  if (compactionCount === 0 && summaryCount > 0) compactionCount = summaryCount;

  const modelRef = managed.model ?? (latestAssistant === undefined
    ? undefined
    : { providerID: latestAssistant.info.providerID, modelID: latestAssistant.info.modelID });

  let contextLimit = 0;
  try {
    const catalog = await ctx.getCatalog();
    if (modelRef !== undefined) {
      const providers = catalog.providers.filter(
        (p) => p.id === modelRef.providerID || p.models[modelRef.modelID] !== undefined,
      );
      for (const provider of providers) {
        const model = provider.models[modelRef.modelID];
        if (model !== undefined && model.limit.context > 0) {
          contextLimit = model.limit.context;
          break;
        }
      }
    }
  } catch {
    /* catalog unavailable: fall through to the default window */
  }
  if (contextLimit <= 0) contextLimit = 200_000;

  const measured = nonNegInt(last.input + last.cacheRead + last.cacheWrite);
  const estimatedTotal = nonNegInt(last.input + last.cacheRead + last.cacheWrite + last.output + last.reasoning);
  const modelWindow = modelRef === undefined
    ? {}
    : { model: { id: modelRef.modelID, providerID: modelRef.providerID } };

  const promptTools = [...toolStats.entries()]
    .slice(0, topItems)
    .map(([name, stat]) => ({
      label: name,
      source: "tool",
      chars: nonNegInt(stat.chars),
      tokens: nonNegInt(Math.ceil(stat.chars / 4)),
      ...(includeText ? { text: stat.text } : {}),
    }));

  const buckets: Array<{
    id: "chat" | "reasoning" | "files";
    tokens: number;
    count: number;
    items: Array<{ id: string; label: string; tokens: number; chars: number }>;
  }> = [
    {
      id: "chat",
      tokens: estimatedTotal,
      count: messages.length,
      items: [],
    },
  ];
  if (sessionTotals.reasoning > 0) {
    buckets.push({
      id: "reasoning",
      tokens: sessionTotals.reasoning,
      count: assistants.filter((m) => tokensOf(m.info).reasoning > 0).length,
      items: [],
    });
  }
  if (media.count > 0) {
    buckets.push({
      id: "files",
      tokens: nonNegInt(Math.ceil(media.bytes / 4)),
      count: media.count,
      items: [],
    });
  }

  const steps: Array<{
    seq: number;
    messageID: string;
    prompt: number;
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
    delta: number;
    label: string;
  }> = [];
  let previousPrompt = 0;
  for (const [index, message] of messages.entries()) {
    if (!isAssistantMessage(message)) continue;
    const t = tokensOf(message.info);
    const prompt = nonNegInt(t.input + t.cacheRead + t.cacheWrite);
    steps.push({
      seq: nonNegInt(steps.length),
      messageID: wireMessageID(message.info.id),
      prompt,
      input: t.input,
      output: t.output,
      reasoning: t.reasoning,
      cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite,
      delta: signedInt(prompt - previousPrompt),
      label: message.info.modelID !== "" ? message.info.modelID : `step-${index}`,
    });
    previousPrompt = prompt;
  }

  const prompt = {
    source: "estimated" as const,
    system: [] as Array<{ label: string; source: string; chars: number; tokens: number; text?: string }>,
    tools: promptTools,
  };

  return {
    sessionID: wireSessionID(sessionID),
    throughSeq: nonNegInt(messages.length),
    compacted: compactionCount > 0,
    compactionCount: nonNegInt(compactionCount),
    estimatedTotal,
    window: {
      measured,
      limit: nonNegInt(contextLimit),
      lastOutput: last.output,
      lastReasoning: last.reasoning,
      ...modelWindow,
    },
    cache: {
      last: {
        input: last.input,
        cacheRead: last.cacheRead,
        cacheWrite: last.cacheWrite,
      },
      session: {
        input: sessionTotals.input,
        cacheRead: sessionTotals.cacheRead,
        cacheWrite: sessionTotals.cacheWrite,
      },
      misses: nonNegInt(misses),
    },
    media: {
      count: nonNegInt(media.count),
      bytes: nonNegInt(media.bytes),
    },
    prompt,
    buckets,
    steps,
  };
}

// ---------------------------------------------------------------------
// Factory billing / usage limits
// ---------------------------------------------------------------------

export const FACTORY_BILLING_URL = "https://api.factory.ai/api/billing/limits";
export const FACTORY_USAGE_URL = "https://app.factory.ai/settings/billing";
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const FACTORY_ALIASES = ["factory", "factory-droid"];

export interface FactoryUsageClientOptions {
  fetch?: typeof fetch | undefined;
  getApiKey?: (() => string | null | undefined) | undefined;
  ttlMs?: number | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
}

interface RawBillingEntry {
  usedPercent?: unknown;
  windowEnd?: unknown;
}

function entryMeter(entry: RawBillingEntry, tier: "standard" | "core"): V2UsageMeter | undefined {
  if (typeof entry.usedPercent !== "number" || !Number.isFinite(entry.usedPercent)) return undefined;
  let resetsAt = 0;
  if (typeof entry.windowEnd === "string") {
    const ms = Date.parse(entry.windowEnd);
    if (Number.isFinite(ms)) resetsAt = ms;
  } else if (typeof entry.windowEnd === "number" && Number.isFinite(entry.windowEnd)) {
    resetsAt = entry.windowEnd;
  }
  // Core (overage) windows carry no reset timestamp while inactive; skip
  // them exactly like contrib/quota-patch/factory.js does.
  if (tier === "core" && resetsAt === 0) return undefined;
  const percent = Math.min(100, Math.max(0, entry.usedPercent));
  return { percent, limited: percent >= 100, resetsAt };
}

interface ParsedMeters {
  rolling?: V2UsageMeter;
  weekly?: V2UsageMeter;
  monthly?: V2UsageMeter;
  found: number;
}

const METER_ALIASES: Record<"rolling" | "weekly" | "monthly", string[]> = {
  rolling: ["fiveHour", "5h", "rolling"],
  weekly: ["weekly", "week"],
  monthly: ["monthly", "month"],
};

/** Parse a Factory billing payload into the three `UsageLimits.Go` meters. */
export function parseFactoryBilling(payload: unknown): ParsedMeters {
  const out: ParsedMeters = { found: 0 };
  if (payload === null || typeof payload !== "object") return out;
  const record = payload as Record<string, unknown>;
  const limitsRaw = record.limits;
  if (limitsRaw === null || typeof limitsRaw !== "object") return out;
  const limits = limitsRaw as Record<string, unknown>;

  const tiers: Array<{ name: "standard" | "core"; data: Record<string, unknown> }> = [];
  for (const tierName of ["standard", "core"] as const) {
    const tier = limits[tierName];
    if (tier !== null && typeof tier === "object") {
      tiers.push({ name: tierName, data: tier as Record<string, unknown> });
    }
  }
  // Some billing variants expose the window entries directly under `limits`.
  if (tiers.length === 0) tiers.push({ name: "standard", data: limits });

  for (const key of ["rolling", "weekly", "monthly"] as const) {
    if (out[key] !== undefined) continue;
    for (const tier of tiers) {
      for (const alias of METER_ALIASES[key]) {
        const candidate = tier.data[alias];
        if (candidate === null || typeof candidate !== "object") continue;
        const meter = entryMeter(candidate as RawBillingEntry, tier.name);
        if (meter !== undefined) {
          out[key] = meter;
          out.found++;
          break;
        }
      }
      if (out[key] !== undefined) break;
    }
  }
  return out;
}

function defaultMeter(): V2UsageMeter {
  return { percent: 0, limited: false, resetsAt: 0 };
}

function defaultKeyFile(): string {
  const override = process.env.OCDROID_KEY_FILE?.trim();
  if (override !== undefined && override !== "") return override;
  return path.join(homedir(), ".config", "openchamber-droid-connector", "api-key");
}

function opencodeAuthFile(): string {
  const dataHome = process.env.XDG_DATA_HOME?.trim();
  const base = dataHome !== undefined && dataHome !== "" ? dataHome : path.join(homedir(), ".local", "share");
  return path.join(base, "opencode", "auth.json");
}

function keyFromOpencodeAuth(): string | undefined {
  try {
    const file = opencodeAuthFile();
    if (!existsSync(file)) return undefined;
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (raw === null || typeof raw !== "object") return undefined;
    const root = raw as Record<string, unknown>;
    for (const alias of FACTORY_ALIASES) {
      const entry = root[alias];
      if (typeof entry === "string" && entry.trim() !== "") return entry.trim();
      if (entry !== null && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        const key = obj.key ?? obj.token;
        if (typeof key === "string" && key.trim() !== "") return key.trim();
      }
    }
  } catch {
    /* no auth file or malformed: treat as unconfigured */
  }
  return undefined;
}

/**
 * Resolve the Factory API key using the same precedence as the adapter:
 * FACTORY_API_KEY → ~/.config/openchamber-droid-connector/api-key (or
 * OCDROID_KEY_FILE) → OpenCode auth.json factory entry. Never logs the value.
 */
export function resolveFactoryApiKey(): string | null {
  const envKey = process.env.FACTORY_API_KEY;
  if (typeof envKey === "string" && envKey.trim() !== "") return envKey.trim();
  try {
    const file = defaultKeyFile();
    if (existsSync(file)) {
      const content = readFileSync(file, "utf8").trim();
      if (content !== "") return content;
    }
  } catch {
    /* fall through to the OpenCode auth entry */
  }
  return keyFromOpencodeAuth() ?? null;
}

async function fetchFactoryLimits(
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<V2UsageLimits> {
  let response: Response;
  try {
    response = await fetchImpl(FACTORY_BILLING_URL, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": "OpenChamber quota provider",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new UsageError(
      503,
      "ServiceUnavailableError",
      timedOut ? "Factory usage request timed out" : "Factory usage request failed",
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new UsageError(503, "ServiceUnavailableError", "Factory authentication failed");
  }
  if (!response.ok) {
    throw new UsageError(503, "ServiceUnavailableError", `Factory usage API returned HTTP ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new UsageError(503, "ServiceUnavailableError", "Factory usage data could not be parsed");
  }
  const parsed = parseFactoryBilling(payload);
  if (parsed.found === 0) {
    throw new UsageError(503, "ServiceUnavailableError", "Factory usage data could not be parsed");
  }
  return {
    workspace: {
      id: "factory",
      name: "Factory Droid",
      usageURL: FACTORY_USAGE_URL,
    },
    go: {
      rolling: parsed.rolling ?? defaultMeter(),
      weekly: parsed.weekly ?? defaultMeter(),
      monthly: parsed.monthly ?? defaultMeter(),
    },
    budgets: [],
  };
}

export class FactoryUsageClient {
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly getApiKeyFn: (() => string | null | undefined) | undefined;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private cached: { limits: V2UsageLimits; fetchedAt: number } | undefined;
  private inFlight: Promise<V2UsageLimits> | undefined;

  constructor(opts: FactoryUsageClientOptions = {}) {
    this.fetchImpl = opts.fetch;
    this.getApiKeyFn = opts.getApiKey;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Return current limits, using the 60s success cache. Returns null when no
   * Factory API key is configured. Throws UsageError(503) on network/auth/parse
   * failures (falling back to a stale cached value when one exists).
   */
  async getLimits(): Promise<V2UsageLimits | null> {
    const now = this.now();
    if (this.cached !== undefined && now - this.cached.fetchedAt < this.ttlMs) {
      return this.cached.limits;
    }
    const apiKey = this.getApiKeyFn !== undefined ? this.getApiKeyFn() : resolveFactoryApiKey();
    if (apiKey === null || apiKey === undefined || apiKey.trim() === "") return null;
    if (this.inFlight !== undefined) return this.inFlight;
    const fetchImpl = this.fetchImpl ?? globalThis.fetch;
    const promise = fetchFactoryLimits(apiKey.trim(), fetchImpl, this.timeoutMs)
      .then((limits) => {
        this.cached = { limits, fetchedAt: this.now() };
        return limits;
      })
      .catch((err: unknown) => {
        if (this.cached !== undefined) return this.cached.limits;
        throw err;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    this.inFlight = promise;
    return promise;
  }

  clearCache(): void {
    this.cached = undefined;
  }
}

/** Convenience singleton used by routes unless a test injects its own client. */
export function createFactoryUsageClient(opts: FactoryUsageClientOptions = {}): FactoryUsageClient {
  return new FactoryUsageClient(opts);
}
