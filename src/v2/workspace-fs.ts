/**
 * Track D — workspace file system service for the 2.6.6 `/api/fs/*` and
 * `/api/experimental/fs/*` routes.
 *
 * Every path is resolved inside the requested location directory. `..`
 * segments, absolute paths outside the location and symlink escapes are
 * rejected with 403; missing targets/locations return 404. Reads support
 * ETag/Last-Modified conditional requests and single-range 206/416 responses.
 * Watchers debounce `fs.watch` events and emit `filesystem.changed` envelopes.
 */

import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  watch as fsWatch,
  writeFileSync,
  type FSWatcher,
  type Stats,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { genV2Id, V2_ERROR_TAGS, type V2Envelope, type V2FileEntry } from "./types.js";

const execFileAsync = promisify(execFile);

export class WorkspaceFsError extends Error {
  readonly status: number;
  readonly tag: string;

  constructor(status: number, tag: string, message: string) {
    super(message);
    this.name = "WorkspaceFsError";
    this.status = status;
    this.tag = tag;
  }
}

function forbidden(message: string): WorkspaceFsError {
  return new WorkspaceFsError(403, V2_ERROR_TAGS.forbidden, message);
}

function notFound(message: string): WorkspaceFsError {
  return new WorkspaceFsError(404, V2_ERROR_TAGS.notFound, message);
}

function invalid(message: string): WorkspaceFsError {
  return new WorkspaceFsError(400, V2_ERROR_TAGS.invalidRequest, message);
}

export interface WorkspaceFsOptions {
  /** Debounce for watch events in ms (default 80). */
  debounceMs?: number | undefined;
  emitV2Event?: ((directory: string, event: V2Envelope) => void) | undefined;
  /** How long a `find()` path index stays fresh before it is rescanned (default 10000). */
  findIndexTtlMs?: number | undefined;
  /** Test hook: overrides how `find()` lists the files under a root. */
  rgFiles?: ((root: string) => Promise<string[] | undefined>) | undefined;
}

export interface ResolvedPath {
  /** Canonical location root. */
  root: string;
  /** Real (symlink-resolved) target path. */
  target: string;
  /** Path relative to the location root, `/` separated ("" for root). */
  rel: string;
  exists: boolean;
}

export interface ReadFileOptions {
  range?: string | undefined;
  ifNoneMatch?: string | undefined;
  ifModifiedSince?: string | undefined;
}

export interface ReadFileResult {
  absolutePath: string;
  fileName: string;
  bytes: Buffer;
  size: number;
  totalSize: number;
  mtimeMs: number;
  etag: string;
  lastModified: string;
  contentType: string;
  status: number;
  headers: Record<string, string>;
}

export interface FindOptions {
  query: string;
  type?: "file" | "directory" | undefined;
  limit?: number | undefined;
}

interface WatcherState {
  key: string;
  directory: string;
  root: string;
  target: string;
  relBase: string;
  isDir: boolean;
  watcher: FSWatcher;
  timer: NodeJS.Timeout | undefined;
  pending: Map<string, string>;
  known: Set<string>;
  closed: boolean;
}

/** Cached path index backing `find()`: files from ripgrep, directories as their prefixes. */
interface FindIndexState {
  files: string[];
  dirs: string[];
  builtAt: number;
  refreshing: Promise<void> | undefined;
}

function lstatOrNull(p: string): Stats | undefined {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve symlinks in the longest existing prefix of `p`, keeping missing
 * trailing segments. Broken symlinks are rejected because following them on
 * write could escape the location.
 */
function realizePath(p: string): string {
  let current = path.resolve(p);
  const suffix: string[] = [];
  for (;;) {
    const st = lstatOrNull(current);
    if (st !== undefined) {
      if (st.isSymbolicLink()) {
        let real: string;
        try {
          real = realpathSync(current);
        } catch {
          throw forbidden("path is a broken or escaping symbolic link");
        }
        return suffix.length === 0 ? real : path.join(real, ...suffix);
      }
      let real: string;
      try {
        real = realpathSync(current);
      } catch {
        throw forbidden("path cannot be resolved safely");
      }
      return suffix.length === 0 ? real : path.join(real, ...suffix);
    }
    const parent = path.dirname(current);
    if (parent === current) return path.join(current, ...suffix);
    suffix.unshift(path.basename(current));
    current = parent;
  }
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function validateInputPath(input: string): string {
  if (input.includes("\0")) throw invalid("path contains a NUL byte");
  const normalized = input.replaceAll("\\", "/");
  if (normalized.split("/").some((part) => part === "..")) {
    throw forbidden("path traversal is not allowed");
  }
  return input;
}

export function resolveWorkspacePath(directory: string, input: string | undefined, opts: { allowRoot?: boolean } = {}): ResolvedPath {
  let root: string;
  try {
    root = realpathSync(directory);
  } catch {
    throw notFound(`location not found: ${directory}`);
  }
  let rootStat: Stats;
  try {
    rootStat = statSync(root);
  } catch {
    throw notFound(`location not found: ${directory}`);
  }
  if (!rootStat.isDirectory()) throw notFound(`location is not a directory: ${directory}`);

  const raw = input === undefined || input === "" ? "." : validateInputPath(input);
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  // Reject absolute paths outside the root before touching the filesystem;
  // they are still allowed when they point inside the location.
  if (path.isAbsolute(raw)) {
    const lexical = path.relative(root, candidate);
    if (lexical.startsWith("..") && !isInside(root, realizePath(candidate))) {
      throw forbidden("path escapes the location directory");
    }
  }
  const target = realizePath(candidate);
  if (!isInside(root, target)) throw forbidden("path escapes the location directory");

  let rel = path.relative(root, candidate);
  if (rel === ".") rel = "";
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    // An absolute path reached the same directory through a symlink; derive
    // the display path from the canonical target instead.
    rel = path.relative(root, target);
    if (rel === ".") rel = "";
  }
  if (rel.split(path.sep).some((part) => part === "..")) throw forbidden("path escapes the location directory");
  if (rel === "" && opts.allowRoot === false) throw forbidden("the location root itself is not a file");

  return { root, target, rel: toPosix(rel), exists: existsSync(target) };
}

function joinRel(base: string, name: string): string {
  return base === "" ? name : `${base}/${name}`;
}

function normalizeRelFile(file: string): string | undefined {
  const p = toPosix(file).replace(/^\.\//, "");
  if (p === "" || p === ".") return undefined;
  const normalized = path.posix.normalize(p);
  if (normalized === "." || normalized.startsWith("../") || normalized === ".." || path.posix.isAbsolute(normalized)) {
    return undefined;
  }
  return normalized;
}

function contentTypeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case ".txt":
    case ".md":
    case ".mdx":
      return "text/markdown; charset=utf-8";
    case ".json":
    case ".jsonc":
      return "application/json; charset=utf-8";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "text/javascript; charset=utf-8";
    case ".ts":
    case ".tsx":
    case ".jsx":
      return "text/plain; charset=utf-8";
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".pdf":
      return "application/pdf";
    case ".xml":
      return "application/xml; charset=utf-8";
    case ".yaml":
    case ".yml":
      return "text/yaml; charset=utf-8";
    case ".toml":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

interface ParsedRange {
  start: number;
  end: number;
}

function parseRange(header: string, size: number): ParsedRange {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) throw invalid("unsupported Range header");
  const startStr = match[1] ?? "";
  const endStr = match[2] ?? "";
  if (startStr === "" && endStr === "") throw invalid("invalid Range header");
  let start: number;
  let end: number;
  if (startStr === "") {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) throw invalid("invalid Range suffix");
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0) throw invalid("invalid Range start");
    if (endStr === "") {
      end = size - 1;
    } else {
      end = Number(endStr);
      if (!Number.isSafeInteger(end) || end < start) throw invalid("invalid Range end");
    }
  }
  if (size === 0 || start >= size) throw invalid("Range not satisfiable");
  end = Math.min(end, size - 1);
  if (end < start) throw invalid("Range not satisfiable");
  return { start, end };
}

function readSlice(file: string, start: number, length: number): Buffer {
  const out = Buffer.allocUnsafe(length);
  const fd = openSync(file, "r");
  try {
    let offset = 0;
    while (offset < length) {
      const n = readSync(fd, out, offset, length - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === length ? out : out.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function fuzzyScore(entryPath: string, query: string): number | undefined {
  if (query === "") return 0;
  const p = entryPath.toLowerCase();
  const q = query.toLowerCase();
  const base = path.posix.basename(p);
  if (p === q) return 0;
  if (base === q) return 1;
  if (base.startsWith(q)) return 2;
  if (base.includes(q)) return 3;
  if (p.includes(q)) return 4;
  // Subsequence match (fzf-style) over the relative path.
  let qi = 0;
  let first = -1;
  let last = -1;
  for (let i = 0; i < p.length && qi < q.length; i++) {
    if (p[i] === q[qi]) {
      if (first < 0) first = i;
      last = i;
      qi++;
    }
  }
  if (qi === q.length) return 10 + (first < 0 ? 0 : first) + Math.max(0, last - first) * 0.001;
  return undefined;
}

const SKIP_DIRS = new Set([".git", "node_modules"]);

/** Upper bound for one `find()` index scan, mirroring the official home-directory cap. */
const FIND_INDEX_MAX_ENTRIES = 100_000;

function walkEntries(
  root: string,
  base: string,
  opts: { wantFiles: boolean; wantDirs: boolean; skipIgnored: boolean; maxEntries?: number },
): V2FileEntry[] {
  const out: V2FileEntry[] = [];
  const maxEntries = opts.maxEntries ?? Number.POSITIVE_INFINITY;
  const stack: Array<{ abs: string; rel: string }> = [{ abs: root, rel: base }];
  const visited = new Set<string>([root]);
  while (stack.length > 0) {
    const current = stack.pop()!;
    let dirents;
    try {
      dirents = readdirSync(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (opts.skipIgnored && SKIP_DIRS.has(d.name)) continue;
      const abs = path.join(current.abs, d.name);
      const rel = joinRel(current.rel, d.name);
      let isDir = d.isDirectory();
      let isFile = d.isFile();
      let real: string | undefined;
      if (d.isSymbolicLink()) {
        try {
          real = realizePath(abs);
          if (!isInside(root, real)) continue;
          const st = statSync(real);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (opts.wantDirs) out.push({ path: rel, type: "directory" });
        if (!opts.skipIgnored || !SKIP_DIRS.has(d.name)) {
          let realDir = real;
          if (realDir === undefined) {
            try {
              realDir = realpathSync(abs);
            } catch {
              continue;
            }
          }
          if (!visited.has(realDir)) {
            visited.add(realDir);
            stack.push({ abs, rel });
          }
        }
      } else if (isFile && opts.wantFiles) {
        out.push({ path: rel, type: "file" });
      }
      if (out.length >= maxEntries) return out;
    }
  }
  return out;
}

export class WorkspaceFs {
  private readonly emit: ((directory: string, event: V2Envelope) => void) | undefined;
  private readonly debounceMs: number;
  private readonly watchers = new Map<string, WatcherState>();
  private readonly findIndexTtlMs: number;
  private readonly rgFilesOverride: ((root: string) => Promise<string[] | undefined>) | undefined;
  private readonly findIndexes = new Map<string, FindIndexState>();

  constructor(opts: WorkspaceFsOptions = {}) {
    this.emit = opts.emitV2Event;
    this.debounceMs = Math.max(10, opts.debounceMs ?? 80);
    this.findIndexTtlMs = Math.max(0, opts.findIndexTtlMs ?? 10_000);
    this.rgFilesOverride = opts.rgFiles;
  }

  list(directory: string, inputPath?: string): V2FileEntry[] {
    const resolved = resolveWorkspacePath(directory, inputPath);
    if (!resolved.exists) throw notFound(`path not found: ${resolved.rel || "."}`);
    const st = statSync(resolved.target);
    if (!st.isDirectory()) throw invalid(`not a directory: ${resolved.rel}`);
    const entries: V2FileEntry[] = [];
    for (const dirent of readdirSync(resolved.target, { withFileTypes: true })) {
      const full = path.join(resolved.target, dirent.name);
      let type: "file" | "directory" | undefined;
      if (dirent.isDirectory()) type = "directory";
      else if (dirent.isFile()) type = "file";
      else if (dirent.isSymbolicLink()) {
        try {
          const real = realizePath(full);
          if (!isInside(resolved.root, real)) continue;
          const targetStat = statSync(real);
          if (targetStat.isDirectory()) type = "directory";
          else if (targetStat.isFile()) type = "file";
        } catch {
          continue;
        }
      }
      if (type === undefined) continue;
      entries.push({ path: joinRel(resolved.rel, dirent.name), type });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return entries;
  }

  async find(directory: string, opts: FindOptions): Promise<V2FileEntry[]> {
    const resolved = resolveWorkspacePath(directory, ".");
    const wantFiles = opts.type === undefined || opts.type === "file";
    const wantDirs = opts.type === undefined || opts.type === "directory";
    const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 100)));

    const index = await this.findIndex(resolved.root);
    const candidates: V2FileEntry[] = [];
    if (wantFiles) for (const p of index.files) candidates.push({ path: p, type: "file" });
    if (wantDirs) for (const p of index.dirs) candidates.push({ path: p, type: "directory" });

    const scored: Array<{ entry: V2FileEntry; score: number }> = [];
    for (const entry of candidates) {
      const score = fuzzyScore(entry.path, opts.query);
      if (score === undefined) continue;
      scored.push({ entry, score });
    }
    scored.sort((a, b) => a.score - b.score || a.entry.path.length - b.entry.path.length || a.entry.path.localeCompare(b.entry.path));
    return scored.slice(0, limit).map((s) => s.entry);
  }

  /**
   * Returns the cached path index for a workspace root, rescanning at most once
   * per TTL. A failed scan keeps the previous index (or an empty one) instead of
   * failing the request: `find()` is best effort, like the official server.
   */
  private async findIndex(root: string): Promise<FindIndexState> {
    const existing = this.findIndexes.get(root);
    if (existing !== undefined) {
      if (existing.refreshing !== undefined) {
        await existing.refreshing;
        return existing;
      }
      if (Date.now() - existing.builtAt < this.findIndexTtlMs) return existing;
    }
    const state: FindIndexState = existing ?? { files: [], dirs: [], builtAt: Number.NEGATIVE_INFINITY, refreshing: undefined };
    state.refreshing = this.scanFindIndex(root)
      .then((next) => {
        state.files = next.files;
        state.dirs = next.dirs;
      })
      .catch(() => {
        // Keep whatever the previous scan produced; never turn a scan problem
        // into a 500 for the caller.
      })
      .finally(() => {
        state.builtAt = Date.now();
        state.refreshing = undefined;
      });
    this.findIndexes.set(root, state);
    await state.refreshing;
    return state;
  }

  private async scanFindIndex(root: string): Promise<{ files: string[]; dirs: string[] }> {
    let files = this.rgFilesOverride !== undefined ? await this.rgFilesOverride(root) : await this.rgFiles(root);
    if (files === undefined) {
      // `rg` could not run at all: bounded synchronous walk as the last resort.
      files = walkEntries(root, "", {
        wantFiles: true,
        wantDirs: false,
        skipIgnored: true,
        maxEntries: FIND_INDEX_MAX_ENTRIES,
      }).map((e) => e.path);
    }
    files = files.slice(0, FIND_INDEX_MAX_ENTRIES);
    const dirs = new Set<string>();
    for (const file of files) {
      const parts = file.split("/");
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    }
    return { files, dirs: [...dirs] };
  }

  private async rgFiles(root: string): Promise<string[] | undefined> {
    try {
      const { stdout } = await execFileAsync(
        "rg",
        ["--files", "--hidden", "--glob", "!.git", "--glob", "!.git/**", "--glob", "!node_modules", "--glob", "!node_modules/**"],
        { cwd: root, maxBuffer: 16 * 1024 * 1024, timeout: 8000 },
      );
      return stdout
        .split(/\r?\n/)
        .map((line) => normalizeRelFile(line))
        .filter((line): line is string => line !== undefined);
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      // No matches is an empty result, not a failure.
      if (code === 1) return [];
      // `rg` may be missing: the caller falls back to a bounded walk.
      if (code === "ENOENT") return undefined;
      // Timeout / buffer overflow / other: rethrow so the cached index survives.
      throw err;
    }
  }

  read(directory: string, inputPath: string, opts: ReadFileOptions = {}): ReadFileResult {
    const resolved = resolveWorkspacePath(directory, inputPath, { allowRoot: false });
    if (!resolved.exists) throw notFound(`file not found: ${resolved.rel}`);
    const st = statSync(resolved.target);
    if (!st.isFile()) throw invalid(`not a file: ${resolved.rel}`);

    const size = st.size;
    const mtimeMs = st.mtimeMs;
    const etag = `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
    const lastModified = st.mtime.toUTCString();
    const contentType = contentTypeFor(resolved.target);
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      ETag: etag,
      "Last-Modified": lastModified,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    };

    if (opts.ifNoneMatch !== undefined && opts.ifNoneMatch.trim() !== "") {
      const tags = opts.ifNoneMatch.split(",").map((t) => t.trim());
      if (tags.includes("*") || tags.some((tag) => tag === etag || tag === `W/${etag}`)) {
        return {
          absolutePath: resolved.target,
          fileName: path.basename(resolved.target),
          bytes: Buffer.alloc(0),
          size,
          totalSize: size,
          mtimeMs,
          etag,
          lastModified,
          contentType,
          status: 304,
          headers,
        };
      }
    } else if (opts.ifModifiedSince !== undefined && opts.ifModifiedSince.trim() !== "") {
      const since = Date.parse(opts.ifModifiedSince);
      if (Number.isFinite(since) && Math.floor(mtimeMs / 1000) * 1000 <= since) {
        return {
          absolutePath: resolved.target,
          fileName: path.basename(resolved.target),
          bytes: Buffer.alloc(0),
          size,
          totalSize: size,
          mtimeMs,
          etag,
          lastModified,
          contentType,
          status: 304,
          headers,
        };
      }
    }

    if (opts.range !== undefined && opts.range.trim() !== "") {
      let range: ParsedRange;
      try {
        range = parseRange(opts.range, size);
      } catch (err) {
        if (err instanceof WorkspaceFsError) {
          const error = new WorkspaceFsError(416, "RangeNotSatisfiableError", "Requested range not satisfiable");
          (error as WorkspaceFsError & { contentRange?: string }).contentRange = `bytes */${size}`;
          throw error;
        }
        throw err;
      }
      const length = range.end - range.start + 1;
      const bytes = readSlice(resolved.target, range.start, length);
      const rangeHeaders: Record<string, string> = {
        ...headers,
        "Content-Length": String(bytes.length),
        "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
      };
      return {
        absolutePath: resolved.target,
        fileName: path.basename(resolved.target),
        bytes,
        size: bytes.length,
        totalSize: size,
        mtimeMs,
        etag,
        lastModified,
        contentType,
        status: 206,
        headers: rangeHeaders,
      };
    }

    const bytes = readFileSync(resolved.target);
    headers["Content-Length"] = String(bytes.length);
    return {
      absolutePath: resolved.target,
      fileName: path.basename(resolved.target),
      bytes,
      size: bytes.length,
      totalSize: size,
      mtimeMs,
      etag,
      lastModified,
      contentType,
      status: 200,
      headers,
    };
  }

  write(directory: string, inputPath: string, bytes: Buffer): { path: string } {
    if (inputPath.trim() === "") throw invalid("path is required");
    const resolved = resolveWorkspacePath(directory, inputPath, { allowRoot: false });
    if (resolved.rel === "") throw forbidden("cannot write to the location root");
    const parent = path.dirname(resolved.target);
    const parentRealized = realizePath(parent);
    if (!isInside(resolved.root, parentRealized)) throw forbidden("path escapes the location directory");
    let target = resolved.target;
    if (existsSync(target)) {
      const st = lstatOrNull(target);
      if (st?.isDirectory()) throw invalid(`target is a directory: ${resolved.rel}`);
      if (st?.isSymbolicLink()) {
        const real = realizePath(target);
        if (!isInside(resolved.root, real)) throw forbidden("path escapes the location directory");
        target = real;
      }
    }
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    return { path: target };
  }

  watch(directory: string, inputPath: string): void {
    const resolved = resolveWorkspacePath(directory, inputPath);
    if (!resolved.exists) throw notFound(`path not found: ${resolved.rel || "."}`);
    const st = statSync(resolved.target);
    if (!st.isDirectory() && !st.isFile()) throw invalid("only files and directories can be watched");
    const key = resolved.target;
    if (this.watchers.has(key)) return;

    const isDir = st.isDirectory();
    const watchTarget = isDir ? resolved.target : path.dirname(resolved.target);
    const relBase = isDir ? resolved.rel : path.posix.dirname(resolved.rel);
    const known = new Set<string>();
    if (isDir) {
      for (const e of walkEntries(resolved.root, resolved.rel, { wantFiles: true, wantDirs: false, skipIgnored: false })) {
        known.add(e.path);
      }
    } else if (existsSync(resolved.target)) {
      known.add(resolved.rel);
    }

    const state: WatcherState = {
      key,
      directory,
      root: resolved.root,
      target: resolved.target,
      relBase: relBase === "." ? "" : relBase,
      isDir,
      watcher: undefined as unknown as FSWatcher,
      timer: undefined,
      pending: new Map(),
      known,
      closed: false,
    };

    try {
      state.watcher = fsWatch(watchTarget, { recursive: isDir }, (eventType, filename) => {
        if (state.closed) return;
        const rawName = filename === null ? (isDir ? undefined : path.basename(resolved.target)) : filename.toString();
        if (rawName === undefined) return;
        let rel: string | undefined;
        if (isDir) {
          rel = normalizeRelFile(joinRel(state.relBase, rawName));
        } else {
          // Watching the parent: ignore siblings.
          if (rawName !== path.basename(resolved.target)) return;
          rel = normalizeRelFile(resolved.rel);
        }
        if (rel === undefined) return;
        state.pending.set(rel, eventType);
        if (state.timer !== undefined) clearTimeout(state.timer);
        state.timer = setTimeout(() => this.flushWatcher(state), this.debounceMs);
      });
      state.watcher.on("error", () => {
        this.removeWatcherState(state);
      });
    } catch (err) {
      throw new WorkspaceFsError(503, "ServiceUnavailableError", err instanceof Error ? err.message : "cannot watch path");
    }
    this.watchers.set(key, state);
  }

  unwatch(directory: string, inputPath: string): void {
    let resolved: ResolvedPath;
    try {
      resolved = resolveWorkspacePath(directory, inputPath);
    } catch (err) {
      // Escapes remain a security error; missing locations are checked above.
      throw err;
    }
    const key = resolved.target;
    const state = this.watchers.get(key);
    if (state !== undefined) {
      this.removeWatcherState(state);
      this.watchers.delete(key);
    }
  }

  private flushWatcher(state: WatcherState): void {
    state.timer = undefined;
    if (state.closed) return;
    const pending = [...state.pending.entries()];
    state.pending.clear();
    for (const [file, rawEvent] of pending) {
      const abs = path.join(state.root, ...file.split("/"));
      const exists = existsSync(abs);
      let event: "add" | "change" | "unlink";
      if (exists) {
        if (state.known.has(file)) event = "change";
        else {
          event = "add";
          state.known.add(file);
        }
      } else if (state.known.has(file)) {
        event = "unlink";
        state.known.delete(file);
      } else {
        continue;
      }
      // rawEvent is intentionally only used as a hint: existence + known set
      // produce the canonical add/change/unlink classification.
      void rawEvent;
      const envelope: V2Envelope = {
        id: genV2Id("evt"),
        created: Date.now(),
        type: "filesystem.changed",
        location: { directory: state.directory },
        data: { file, event },
      };
      this.emit?.(state.directory, envelope);
    }
  }

  private removeWatcherState(state: WatcherState): void {
    if (state.closed) return;
    state.closed = true;
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.pending.clear();
    try {
      state.watcher.removeAllListeners();
      state.watcher.close();
    } catch {
      /* watcher may already be closed */
    }
  }

  /** Close and clear every active watcher (Phase 2 server shutdown hook). */
  closeAllWatchers(): void {
    for (const state of this.watchers.values()) this.removeWatcherState(state);
    this.watchers.clear();
  }

  /** Alias used by shutdown code. */
  dispose(): void {
    this.closeAllWatchers();
  }

  get watcherCount(): number {
    return this.watchers.size;
  }
}
