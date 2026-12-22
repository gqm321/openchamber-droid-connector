/**
 * Durable session registry + Droid session-file discovery.
 *
 * Droid's own files under
 * `~/.factory/sessions/<cwd with / replaced by ->/<sessionId>.jsonl` and
 * `<sessionId>.settings.json` are the single source of truth for session
 * title, parent, archive state, model, and transcript.
 *
 * `SessionStore` persists only adapter-owned UI metadata (`metadata`) that
 * Droid itself does not store.
 *
 * OpenChamber session ids are derived from the Droid session id (`ses_` + the
 * UUID without hyphens), so they are stable across restarts and reversible.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function ocIdFor(droidSessionId: string): string {
  return `ses_${droidSessionId.replaceAll("-", "")}`;
}

/** Inverse of {@link ocIdFor}; undefined when the id is not one of ours. */
export function droidIdFor(ocSessionId: string): string | undefined {
  const m = /^ses_([0-9a-f]{32})$/i.exec(ocSessionId);
  if (m === null) return undefined;
  const h = m[1]!.toLowerCase();
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  return UUID_RE.test(id) ? id : undefined;
}

export function droidSessionsRoot(): string {
  return join(homedir(), ".factory", "sessions");
}

/** Compare two filesystem paths, accounting for Windows separator and case differences. */
export function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  if (process.platform !== "win32") return false;
  return resolve(a).toLowerCase() === resolve(b).toLowerCase();
}

/** Droid's per-cwd session directory name (e.g. `-home-user-proj` or `-D-Workspaces-OpenCode`). */
export function droidSessionDirName(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const encoded = trimmed.replaceAll(":", "").replace(/[\\/]+/g, "-");
  return encoded.startsWith("-") ? encoded : `-${encoded}`;
}

/** One session discovered on disk, not (yet) backed by a live droid process. */
export interface ScannedSession {
  droidSessionId: string;
  path: string;
  directory: string;
  title: string;
  titleManuallySet: boolean;
  parentDroidId?: string;
  archivedAt?: number;
  modelId?: string;
  reasoningEffort?: string;
  created: number;
  updated: number;
  mtimeMs: number;
}

/** Adapter-owned metadata that Droid's files do not carry. */
export interface SessionRegistryEntry {
  droidSessionId: string;
  directory: string;
  metadata?: Record<string, unknown>;
  /**
   * Client-supplied session ids (POST /api/session `id`) that must keep
   * resolving to this session across adapter restarts. The in-memory alias
   * map dies with the process; Droid sessions survive it, so the mapping is
   * persisted here.
   */
  aliases?: string[];
  /** Public id this session reports as (the client-requested V2 id). */
  publicId?: string;
  /**
   * Messages accepted with `resume:false`: recorded in the session history but
   * not yet handed to Droid. They survive an adapter restart and are delivered
   * on the next run, exactly once.
   */
  pending?: PersistedPendingDelivery[];
}

/** JSON-safe shape of a pending delivery kept in the registry. */
export interface PersistedPendingDelivery {
  id: string;
  text: string;
  delivery: "steer" | "queue";
  images?: unknown[];
  files?: unknown[];
  note?: string;
  model?: { providerID: string; modelID: string };
  variant?: string;
  agent?: string;
}

const HEAD_BYTES = 16 * 1024;

function readHead(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(Math.min(HEAD_BYTES, Math.max(statSync(path).size, 1)));
    const read = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return undefined;
}

interface SessionStartRecord {
  type?: string;
  id?: unknown;
  title?: unknown;
  isSessionTitleManuallySet?: unknown;
  parent?: unknown;
  cwd?: unknown;
  decompSessionType?: unknown;
}

interface SessionSettingsRecord {
  model?: unknown;
  reasoningEffort?: unknown;
  archivedAt?: unknown;
  archived?: unknown;
  btwSource?: unknown;
  tags?: unknown;
}

/** Droid stores normal per-cwd sessions under `-<encoded-path>`; special dirs like `btw` and `<uuid>` are not project lists. */
function isProjectSessionDir(name: string): boolean {
  return name.startsWith("-");
}

function isBtwForkSettings(settings: SessionSettingsRecord): boolean {
  if (settings.btwSource !== undefined && settings.btwSource !== null) return true;
  if (Array.isArray(settings.tags)) {
    return settings.tags.some(
      (tag) => tag !== null && typeof tag === "object" && (tag as { name?: unknown }).name === "btw-fork",
    );
  }
  return false;
}

export function scanSessionFile(path: string, options?: { includeEmpty?: boolean }): ScannedSession | undefined {
  if (basename(dirname(path)) === "btw") return undefined;
  const fileName = basename(path);
  const droidSessionId = fileName.slice(0, -".jsonl".length);
  if (!UUID_RE.test(droidSessionId)) return undefined;
  const head = readHead(path);
  const newlineAt = head.indexOf("\n");
  const firstLine = newlineAt >= 0 ? head.slice(0, newlineAt) : head;
  let rec: SessionStartRecord;
  try {
    rec = JSON.parse(firstLine) as SessionStartRecord;
  } catch {
    return undefined;
  }
  if (rec.type !== "session_start" || typeof rec.cwd !== "string" || rec.cwd === "") return undefined;
  // Mission/worker sessions are Droid internals, not user conversations.
  if (rec.decompSessionType !== undefined && rec.decompSessionType !== null) return undefined;
  // Factory App hides empty 0-message sessions (a lone `session_start` line with no transcript).
  const hasTranscript = newlineAt >= 0 && head.slice(newlineAt + 1).trim() !== "";
  if (options?.includeEmpty !== true && !hasTranscript) return undefined;

  const st = statSync(path);
  let mtimeMs = st.mtimeMs;
  let archivedAt: number | undefined;
  let modelId: string | undefined;
  let reasoningEffort: string | undefined;

  const settingsPath = path.replace(/\.jsonl$/, ".settings.json");
  if (existsSync(settingsPath)) {
    try {
      const settingsStat = statSync(settingsPath);
      if (settingsStat.mtimeMs > mtimeMs) mtimeMs = settingsStat.mtimeMs;
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as SessionSettingsRecord;
      if (isBtwForkSettings(settings)) return undefined;
      if (typeof settings.model === "string" && settings.model !== "") modelId = settings.model;
      if (typeof settings.reasoningEffort === "string" && settings.reasoningEffort !== "") {
        reasoningEffort = settings.reasoningEffort;
      }
      archivedAt = parseTimestampMs(settings.archivedAt);
      if (archivedAt === undefined && settings.archived === true) {
        archivedAt = Math.floor(settingsStat.mtimeMs);
      }
    } catch {
      /* corrupt or mid-write settings file: keep jsonl fields */
    }
  }

  const parentDroidId = typeof rec.parent === "string" && UUID_RE.test(rec.parent) ? rec.parent : undefined;

  return {
    droidSessionId,
    path,
    directory: rec.cwd,
    title: typeof rec.title === "string" && rec.title !== "" ? rec.title : `Droid session ${droidSessionId.slice(0, 8)}`,
    titleManuallySet: rec.isSessionTitleManuallySet === true,
    ...(parentDroidId !== undefined ? { parentDroidId } : {}),
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    created: Math.floor(st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs),
    updated: Math.floor(mtimeMs),
    mtimeMs,
  };
}

function scanDir(dir: string): ScannedSession[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: ScannedSession[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      const s = scanSessionFile(join(dir, name));
      if (s !== undefined) out.push(s);
    } catch {
      /* unreadable file: skip it, never take the server down */
    }
  }
  return out;
}

/** Sessions Droid recorded for `directory`. The header cwd is authoritative. */
export function scanDroidSessions(directory: string): ScannedSession[] {
  return scanDir(join(droidSessionsRoot(), droidSessionDirName(directory)))
    .filter((s) => samePath(s.directory, directory))
    .sort((a, b) => b.updated - a.updated);
}

/** Every session on disk, regardless of directory. */
export function scanAllDroidSessions(): ScannedSession[] {
  const root = droidSessionsRoot();
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return [];
  }
  return dirs
    .filter(isProjectSessionDir)
    .flatMap((d) => scanDir(join(root, d)))
    .sort((a, b) => b.updated - a.updated);
}

/** Newest mtime across a session directory and its `.jsonl`/`.settings.json` files. */
function dirFilesMtime(dir: string): number | undefined {
  try {
    let newest = statSync(dir).mtimeMs;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl") && !name.endsWith(".settings.json")) continue;
      try {
        const m = statSync(join(dir, name)).mtimeMs;
        if (m > newest) newest = m;
      } catch {
        /* vanished mid-scan */
      }
    }
    return newest;
  } catch {
    return undefined;
  }
}

/** Newest mtime across the sessions root and its subdirectories/files (scan cache key). */
export function droidSessionsMtime(directory?: string): number | undefined {
  const root = droidSessionsRoot();
  try {
    if (directory !== undefined) return dirFilesMtime(join(root, droidSessionDirName(directory)));
    let newest = statSync(root).mtimeMs;
    for (const name of readdirSync(root)) {
      if (!isProjectSessionDir(name)) continue;
      const m = dirFilesMtime(join(root, name));
      if (m !== undefined && m > newest) newest = m;
    }
    return newest;
  } catch {
    return undefined;
  }
}

/** Locate a session's JSONL: the expected per-cwd path first, then a full scan. */
export function findSessionFile(droidSessionId: string, directory?: string): string | undefined {
  const root = droidSessionsRoot();
  const file = `${droidSessionId}.jsonl`;
  if (directory !== undefined) {
    const direct = join(root, droidSessionDirName(directory), file);
    if (existsSync(direct)) return direct;
  }
  try {
    for (const d of readdirSync(root)) {
      if (!isProjectSessionDir(d)) continue;
      const p = join(root, d, file);
      if (existsSync(p)) return p;
    }
  } catch {
    /* no sessions dir yet */
  }
  return undefined;
}

/** Size of the last model call Droid recorded for a session, i.e. its current context. */
export interface LastCallUsage {
  input: number;
  output: number;
  cacheRead: number;
}

export function readLastCallUsage(sessionFile: string): LastCallUsage | undefined {
  try {
    const settings = JSON.parse(readFileSync(sessionFile.replace(/\.jsonl$/, ".settings.json"), "utf8")) as { lastCallTokenUsage?: Record<string, unknown> };
    return lastCallUsage(settings.lastCallTokenUsage);
  } catch {
    return undefined;
  }
}

/**
 * Thinking tokens Droid has recorded for the session so far. The per-call usage
 * has no such field; only the session aggregate (`tokenUsage.thinkingTokens`)
 * carries it, which is what live streaming attributes as a delta.
 */
export function readThinkingUsage(sessionFile: string): number | undefined {
  try {
    const settings = JSON.parse(readFileSync(sessionFile.replace(/\.jsonl$/, ".settings.json"), "utf8")) as {
      tokenUsage?: { thinkingTokens?: unknown };
    };
    const value = settings.tokenUsage?.thinkingTokens;
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Droid's `lastCallTokenUsage` object to our shape; all-zero means no call has completed yet. */
export function lastCallUsage(raw: unknown): LastCallUsage | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const usage = { input: num(r.inputTokens), output: num(r.outputTokens), cacheRead: num(r.cacheReadTokens) };
  return usage.input + usage.output + usage.cacheRead > 0 ? usage : undefined;
}

/** Delete a Droid session's transcript, settings, `.bak`/lock files, script artifacts, and snapshot manifest. */
export function removeDroidSessionFiles(droidSessionId: string, directory?: string): void {
  if (!UUID_RE.test(droidSessionId)) return;
  const file = findSessionFile(droidSessionId, directory);
  if (file !== undefined) {
    for (const suffix of [".jsonl", ".jsonl.bak", ".settings.json", ".settings.json.bak", ".jsonl.events.lock"]) {
      const p = file.replace(/\.jsonl$/, suffix);
      try {
        if (existsSync(p)) rmSync(p, { recursive: true, force: true });
      } catch {
        /* already gone */
      }
    }
  }
  const factoryRoot = join(homedir(), ".factory");
  const scriptArtifactsDir = join(factoryRoot, "artifacts", "scripts", droidSessionId);
  try {
    if (existsSync(scriptArtifactsDir)) rmSync(scriptArtifactsDir, { recursive: true, force: true });
  } catch {
    /* best-effort artifact cleanup */
  }
  const snapshotManifest = join(factoryRoot, "snapshots", "manifests", `${droidSessionId}.snapshots.json`);
  try {
    if (existsSync(snapshotManifest)) unlinkSync(snapshotManifest);
  } catch {
    /* best-effort manifest cleanup */
  }
}

/**
 * Persistent oc-session-id to UI metadata registry. Atomic writes, lazy load; a
 * corrupt file degrades to an empty map. Only stores OpenChamber-specific
 * `metadata` that Droid's session files do not carry.
 */
export class SessionStore {
  private readonly file: string;
  private entries: Map<string, SessionRegistryEntry> | undefined;

  constructor(stateDir?: string) {
    const dir = stateDir ?? process.env.OCDROID_STATE_DIR ?? join(homedir(), ".config", "openchamber-droid-connector");
    this.file = join(dir, "sessions.json");
  }

  private load(): Map<string, SessionRegistryEntry> {
    if (this.entries !== undefined) return this.entries;
    this.entries = new Map();
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, SessionRegistryEntry>;
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v.droidSessionId === "string" && typeof v.directory === "string" && this.hasIdData(v)) {
          this.entries.set(k, {
            droidSessionId: v.droidSessionId,
            directory: v.directory,
            ...(v.metadata !== undefined ? { metadata: v.metadata } : {}),
            ...(Array.isArray(v.aliases) ? { aliases: v.aliases.filter((a) => typeof a === "string" && a !== "") } : {}),
            ...(typeof v.publicId === "string" && v.publicId !== "" ? { publicId: v.publicId } : {}),
            ...(Array.isArray(v.pending) ? { pending: v.pending } : {}),
          });
        }
      }
    } catch {
      /* missing or corrupt: start empty */
    }
    return this.entries;
  }

  private hasIdData(v: SessionRegistryEntry): boolean {
    return (
      v.metadata !== undefined ||
      (Array.isArray(v.aliases) && v.aliases.some((a) => a !== "")) ||
      (typeof v.publicId === "string" && v.publicId !== "") ||
      (Array.isArray(v.pending) && v.pending.length > 0)
    );
  }

  private persist(): void {
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.load()), null, 2));
      renameSync(tmp, this.file);
    } catch {
      /* best-effort: the registry only holds OpenChamber UI metadata */
    }
  }

  get(ocSessionId: string): SessionRegistryEntry | undefined {
    return this.load().get(ocSessionId);
  }

  set(ocSessionId: string, entry: SessionRegistryEntry): void {
    const prev = this.load().get(ocSessionId);
    const aliases = entry.aliases ?? prev?.aliases;
    const publicId = entry.publicId ?? prev?.publicId;
    const pending = entry.pending ?? prev?.pending;
    const hasMetadata = entry.metadata !== undefined && Object.keys(entry.metadata).length > 0;
    if (!hasMetadata && (aliases === undefined || aliases.length === 0) && publicId === undefined && (pending === undefined || pending.length === 0)) {
      this.remove(ocSessionId);
      return;
    }
    this.load().set(ocSessionId, {
      droidSessionId: entry.droidSessionId,
      directory: entry.directory,
      ...(entry.metadata !== undefined && Object.keys(entry.metadata).length > 0 ? { metadata: entry.metadata } : {}),
      ...(aliases !== undefined && aliases.length > 0 ? { aliases } : {}),
      ...(publicId !== undefined && publicId !== "" ? { publicId } : {}),
      ...(pending !== undefined && pending.length > 0 ? { pending } : {}),
    });
    this.persist();
  }

  /** Messages accepted with `resume:false` and not yet handed to Droid. */
  getPending(ocSessionId: string): PersistedPendingDelivery[] {
    return [...(this.load().get(ocSessionId)?.pending ?? [])];
  }

  /** Replace the pending list; an empty list drops the field from the entry. */
  setPending(
    ocSessionId: string,
    base: { droidSessionId: string; directory: string },
    pending: PersistedPendingDelivery[],
  ): void {
    const prev = this.load().get(ocSessionId);
    this.set(ocSessionId, {
      droidSessionId: prev?.droidSessionId ?? base.droidSessionId,
      directory: prev?.directory ?? base.directory,
      ...(prev?.metadata !== undefined ? { metadata: prev.metadata } : {}),
      ...(prev?.aliases !== undefined ? { aliases: prev.aliases } : {}),
      ...(prev?.publicId !== undefined ? { publicId: prev.publicId } : {}),
      pending,
    });
  }

  remove(ocSessionId: string): void {
    this.load().delete(ocSessionId);
    this.persist();
  }

  /**
   * Remember that `alias` (a client-supplied session id) refers to `ocSessionId`,
   * durably, so it still resolves after an adapter restart. The first alias also
   * becomes the session's public id when none was recorded yet.
   */
  rememberAlias(ocSessionId: string, alias: string): void {
    if (alias === "" || alias === ocSessionId) return;
    const prev = this.load().get(ocSessionId);
    const aliases = new Set([...(prev?.aliases ?? []), alias]);
    this.load().set(ocSessionId, {
      droidSessionId: prev?.droidSessionId ?? "",
      directory: prev?.directory ?? "",
      ...(prev?.metadata !== undefined ? { metadata: prev.metadata } : {}),
      aliases: [...aliases],
      ...(prev?.publicId !== undefined ? { publicId: prev.publicId } : { publicId: alias }),
    });
    this.persist();
  }

  /** Reverse lookup: which stored session id does `alias` refer to? */
  resolveAlias(alias: string): string | undefined {
    if (alias === "") return undefined;
    const entries = this.load();
    if (entries.has(alias)) return alias;
    for (const [id, e] of entries) {
      if (e.publicId === alias || e.aliases?.includes(alias)) return id;
    }
    return undefined;
  }

  /** The public id this session reports as (client-requested id), if recorded. */
  getPublicId(ocSessionId: string): string | undefined {
    return this.load().get(ocSessionId)?.publicId;
  }

  directories(): string[] {
    return [...new Set([...this.load().values()].map((e) => e.directory))];
  }
}
