/**
 * Model/provider catalog: Droid's selectable models (SDK `listModels`),
 * translated into OpenCode v2 Provider/Model shapes and cached for the adapter
 * lifetime. All models are exposed under one provider, `droid`, so a model id
 * alone identifies what Droid runs.
 *
 * Context window limits are never probed with throwaway sessions at startup
 * (which previously leaked empty "New Session" entries into local/cloud
 * history). Instead, limits are loaded from a persistent cache on disk and
 * backfilled opportunistically from real sessions via `getContextStats()`.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@factory/droid-sdk/node";
import { getDaemon } from "./daemon.js";

export const PROVIDER_ID = "droid";

interface OCv2Model {
  id: string;
  providerID: string;
  api: { id: string; url: string; npm: string };
  name: string;
  capabilities: {
    temperature: boolean;
    reasoning: boolean;
    attachment: boolean;
    toolcall: boolean;
    input: { text: boolean; audio: boolean; image: boolean; video: boolean; pdf: boolean };
    output: { text: boolean; audio: boolean; image: boolean; video: boolean; pdf: boolean };
    interleaved: boolean;
  };
  cost: { input: number; output: number; cache: { read: number; write: number } };
  limit: { context: number; output: number };
  /** One entry per selectable reasoning effort; the key is what the UI sends back as `variant`. */
  variants: Record<string, { reasoningEffort: string }>;
  options: Record<string, unknown>;
}

export interface OCv2Provider {
  id: string;
  name: string;
  source: "config";
  env: string[];
  options: Record<string, unknown>;
  models: Record<string, OCv2Model>;
}

export interface Catalog {
  providers: OCv2Provider[];
  /** providerID → default modelID */
  defaults: Record<string, string>;
  /**
   * The model Droid would start a new session with. The client pins its picker
   * to this and validates it against the catalog, so it must be listed.
   */
  default?: { providerID: string; modelID: string };
  /** modelID → reasoning efforts Droid accepts for it, used to validate the UI's variant. */
  efforts?: Record<string, { supported: string[]; default: string }>;
}

function contextLimitsFile(stateDir?: string): string {
  const dir = stateDir ?? process.env.OCDROID_STATE_DIR ?? join(homedir(), ".config", "openchamber-droid-connector");
  return join(dir, "context-limits.json");
}

function readCachedLimits(file: string): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (raw !== null && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) out.set(k, v);
      }
    }
  } catch {
    /* missing or corrupt cache: start empty */
  }
  return out;
}

function writeCachedLimits(file: string, limits: Map<string, number>): void {
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(limits), null, 2));
    renameSync(tmp, file);
  } catch {
    /* best-effort cache */
  }
}

let cachedLimits: Map<string, number> | undefined;

/**
 * Record a model's context window size observed from a real session, updating
 * both the in-memory catalog (if already loaded) and the persistent cache.
 */
export function recordContextLimit(catalog: Catalog | undefined, modelId: string, limit: number, stateDir?: string): void {
  if (modelId === "" || !Number.isFinite(limit) || limit <= 0) return;
  if (catalog !== undefined) {
    const model = catalog.providers[0]?.models[modelId];
    if (model !== undefined) model.limit.context = limit;
  }
  const file = contextLimitsFile(stateDir);
  cachedLimits ??= readCachedLimits(file);
  if (cachedLimits.get(modelId) === limit) return;
  cachedLimits.set(modelId, limit);
  writeCachedLimits(file, cachedLimits);
}

function toOCModel(m: ModelInfo, contextLimit: number): OCv2Model {
  const image = m.noImageSupport !== true;
  const efforts = m.supportedReasoningEfforts.filter((e) => e !== "none");
  const reasoning = efforts.length > 0;
  return {
    id: m.id,
    providerID: PROVIDER_ID,
    api: { id: m.id, url: "", npm: "@ai-sdk/openai-compatible" },
    name: m.displayName,
    capabilities: {
      temperature: false,
      reasoning,
      attachment: image,
      toolcall: true,
      input: { text: true, audio: false, image, video: false, pdf: image },
      output: { text: true, audio: false, image: m.supportsImageGeneration === true, video: false, pdf: false },
      interleaved: reasoning,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: contextLimit, output: 0 },
    variants: Object.fromEntries(efforts.map((e) => [e, { reasoningEffort: e }])),
    options: { provider: m.modelProvider },
  };
}

/** The model Droid itself would pick: env override, then the user's settings. */
function configuredDefaultModel(): string | undefined {
  const fromEnv = process.env.OCDROID_MODEL?.trim();
  if (fromEnv) return fromEnv;
  try {
    const raw = JSON.parse(readFileSync(join(homedir(), ".factory", "settings.json"), "utf8")) as {
      sessionDefaultSettings?: { model?: unknown };
      model?: unknown;
    };
    const m = raw.sessionDefaultSettings?.model ?? raw.model;
    if (typeof m === "string" && m !== "") return m;
  } catch {
    /* missing or unparseable settings: fall back to the first listed model */
  }
  return undefined;
}

export async function loadCatalog(_directory?: string, stateDir?: string): Promise<Catalog> {
  const daemon = await getDaemon();
  const models = await daemon.models.list({ includeDisabled: false });
  const file = contextLimitsFile(stateDir);
  cachedLimits = readCachedLimits(file);
  const preferred = configuredDefaultModel();
  const ordered = [...models].sort((a, b) => (a.id === preferred ? -1 : b.id === preferred ? 1 : 0));

  const provider: OCv2Provider = { id: PROVIDER_ID, name: "Droid", source: "config", env: [], options: {}, models: {} };
  const efforts: NonNullable<Catalog["efforts"]> = {};
  for (const m of ordered) {
    provider.models[m.id] = toOCModel(m, cachedLimits.get(m.id) ?? 0);
    efforts[m.id] = { supported: m.supportedReasoningEfforts.map(String), default: String(m.defaultReasoningEffort) };
  }

  const first = ordered[0];
  if (first === undefined) return { providers: [provider], defaults: {}, efforts };
  return {
    providers: [provider],
    defaults: { [PROVIDER_ID]: first.id },
    default: { providerID: PROVIDER_ID, modelID: first.id },
    efforts,
  };
}
