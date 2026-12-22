/**
 * Track D — Git VCS service for `/api/vcs/*`.
 *
 * All commands go through `execFile("git", ...)` with an argument array
 * (never a shell), so user-supplied branch/base/path values cannot inject
 * shell syntax. Responses map to the strict 2.6.6 DTOs in `types.ts`.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  genV2Id,
  V2_ERROR_TAGS,
  type V2Envelope,
  type V2FileDiff,
  type V2VcsInfo,
} from "./types.js";

export class WorkspaceVcsError extends Error {
  readonly status: number;
  readonly tag: string;

  constructor(status: number, tag: string, message: string) {
    super(message);
    this.name = "WorkspaceVcsError";
    this.status = status;
    this.tag = tag;
  }
}

export interface VcsFileStatus {
  file: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
}

export interface VcsBaseInfo {
  name: string;
  ref: string;
  source: "reflog" | "default";
}

export interface VcsDiffOptions {
  mode: "working" | "staged" | "branch" | "committed";
  base?: string | undefined;
  context?: number | undefined;
  untracked?: boolean | "files" | "folders" | undefined;
}

export interface WorkspaceVcsOptions {
  emitV2Event?: ((directory: string, event: V2Envelope) => void) | undefined;
}

interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

function runGit(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 30_000,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
          return;
        }
        const rawCode = (error as NodeJS.ErrnoException & { code?: unknown }).code;
        const code = typeof rawCode === "number" ? rawCode : 1;
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? error.message,
          code,
        });
      },
    );
  });
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args);
  if (result.code !== 0) {
    throw new WorkspaceVcsError(
      503,
      "ServiceUnavailableError",
      `git ${args[0] ?? ""} failed: ${result.stderr.trim() || `exit ${result.code}`}`,
    );
  }
  return result.stdout;
}

function assertDirectory(directory: string): void {
  let st;
  try {
    st = statSync(directory);
  } catch {
    throw new WorkspaceVcsError(404, V2_ERROR_TAGS.notFound, `location not found: ${directory}`);
  }
  if (!st.isDirectory()) {
    throw new WorkspaceVcsError(404, V2_ERROR_TAGS.notFound, `location is not a directory: ${directory}`);
  }
}

async function isGitRepo(directory: string): Promise<boolean> {
  const result = await runGit(directory, ["rev-parse", "--is-inside-work-tree"]);
  return result.code === 0 && result.stdout.trim() === "true";
}

function parseNumstat(stdout: string): Map<string, { additions: number; deletions: number }> {
  const out = new Map<string, { additions: number; deletions: number }>();
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const addRaw = parts[0] ?? "";
    const delRaw = parts[1] ?? "";
    const file = parts.slice(2).join("\t").trim();
    if (file === "") continue;
    const additions = addRaw === "-" ? 0 : Number(addRaw);
    const deletions = delRaw === "-" ? 0 : Number(delRaw);
    if (!Number.isFinite(additions) || !Number.isFinite(deletions)) continue;
    const prev = out.get(file);
    out.set(file, {
      additions: (prev?.additions ?? 0) + Math.max(0, Math.trunc(additions)),
      deletions: (prev?.deletions ?? 0) + Math.max(0, Math.trunc(deletions)),
    });
  }
  return out;
}

interface PorcelainEntry {
  file: string;
  code: string;
  untracked: boolean;
}

function parsePorcelainZ(stdout: string): PorcelainEntry[] {
  if (stdout === "") return [];
  const tokens = stdout.split("\0");
  const entries: PorcelainEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    const file = token.slice(3);
    if (file === "") continue;
    // Rename/copy entries put the original path in the next NUL field.
    if (code.includes("R") || code.includes("C")) {
      const next = tokens[i + 1];
      if (next !== undefined && next !== "") i++;
    }
    entries.push({ file, code, untracked: code === "??" });
  }
  return entries;
}

function statusFromCode(code: string): "added" | "deleted" | "modified" {
  if (code === "??") return "added";
  if (code[0] === "A" || code[1] === "A") return "added";
  if (code[0] === "D" || code[1] === "D") return "deleted";
  return "modified";
}

function safeInt(value: number, fallback = 0): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : fallback;
}

function safeLineCount(file: string): number {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) return 0;
    const buf = readFileSync(file);
    if (buf.includes(0)) return 0;
    if (buf.length === 0) return 0;
    const text = buf.toString("utf8");
    let lines = 0;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
    if (!text.endsWith("\n")) lines++;
    return lines;
  } catch {
    return 0;
  }
}

function decodeGitQuotedPath(raw: string): string {
  let value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    const inner = value.slice(1, -1);
    try {
      value = JSON.parse(`"${inner.replaceAll("\\'", "'")}"`) as string;
    } catch {
      value = inner;
    }
  }
  return value;
}

function stripDiffPrefix(raw: string, prefix: "a/" | "b/"): string {
  const decoded = decodeGitQuotedPath(raw);
  return decoded.startsWith(prefix) ? decoded.slice(prefix.length) : decoded;
}

function parseUnifiedPatch(patch: string): V2FileDiff[] {
  if (patch.trim() === "") return [];
  const lines = patch.split("\n");
  const sections: string[][] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current !== undefined && current.length > 0) sections.push(current);
      current = [line];
    } else if (current !== undefined) {
      current.push(line);
    }
  }
  if (current !== undefined && current.length > 0) sections.push(current);

  const out: V2FileDiff[] = [];
  for (const section of sections) {
    let file: string | undefined;
    let minusPath: string | undefined;
    let plusPath: string | undefined;
    let newFile = false;
    let deletedFile = false;
    let additions = 0;
    let deletions = 0;

    for (const line of section) {
      if (line.startsWith("new file mode ")) newFile = true;
      else if (line.startsWith("deleted file mode ")) deletedFile = true;
      else if (line.startsWith("--- ")) {
        const p = line.slice(4).trim();
        if (p !== "/dev/null") minusPath = stripDiffPrefix(p, "a/");
      } else if (line.startsWith("+++ ")) {
        const p = line.slice(4).trim();
        if (p !== "/dev/null") plusPath = stripDiffPrefix(p, "b/");
      } else if (line.startsWith("+") && !line.startsWith("+++")) additions++;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
    }

    if (plusPath !== undefined) file = plusPath;
    else if (minusPath !== undefined) file = minusPath;
    if (file === undefined) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(section[0] ?? "");
      if (m !== null) file = decodeGitQuotedPath(m[2] ?? m[1] ?? "");
    }
    if (file === undefined) continue;

    let status: "added" | "deleted" | "modified";
    if (newFile || (minusPath === undefined && plusPath !== undefined)) status = "added";
    else if (deletedFile || (plusPath === undefined && minusPath !== undefined)) status = "deleted";
    else status = "modified";

    out.push({
      file,
      patch: section.join("\n"),
      additions: safeInt(additions),
      deletions: safeInt(deletions),
      status,
    });
  }
  return out;
}

function buildUntrackedPatch(root: string, file: string): V2FileDiff | undefined {
  const abs = path.resolve(root, file);
  if (!existsSync(abs)) return undefined;
  let buf: Buffer;
  try {
    const st = statSync(abs);
    if (!st.isFile()) return undefined;
    buf = readFileSync(abs);
  } catch {
    return undefined;
  }
  const binary = buf.includes(0);
  if (binary) {
    return {
      file,
      patch: `diff --git a/${file} b/${file}\nnew file mode 100644\nBinary files /dev/null and b/${file} differ\n`,
      additions: 0,
      deletions: 0,
      status: "added",
    };
  }
  const text = buf.toString("utf8");
  const lines = text === "" ? [] : text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const additions = lines.length;
  let patch = `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n`;
  if (additions === 0) {
    patch += "@@ -0,0 +0,0 @@\n";
  } else {
    patch += `@@ -0,0 +1,${additions} @@\n`;
    patch += lines.map((line) => `+${line}`).join("\n");
    patch += "\n";
  }
  return { file, patch, additions, deletions: 0, status: "added" };
}

export class WorkspaceVcs {
  private readonly emit: ((directory: string, event: V2Envelope) => void) | undefined;
  private lastBranch = new Map<string, string | undefined>();

  constructor(opts: WorkspaceVcsOptions = {}) {
    this.emit = opts.emitV2Event;
  }

  // Exposed for completeness; keeps the event helper reachable when callers
  // want to announce an out-of-band branch change.
  emitBranchUpdated(directory: string, branch: string | undefined): void {
    if (this.emit === undefined) return;
    const envelope: V2Envelope = {
      id: genV2Id("evt"),
      created: Date.now(),
      type: "vcs.branch.updated",
      location: { directory },
      data: branch === undefined ? {} : { branch },
    };
    this.emit(directory, envelope);
  }

  private noteBranch(directory: string, branch: string | undefined): void {
    const seen = this.lastBranch.has(directory);
    const previous = this.lastBranch.get(directory);
    this.lastBranch.set(directory, branch);
    if (seen && previous !== branch) this.emitBranchUpdated(directory, branch);
  }

  async info(directory: string): Promise<V2VcsInfo> {
    assertDirectory(directory);
    if (!(await isGitRepo(directory))) return { branch: {} };
    const currentResult = await runGit(directory, ["symbolic-ref", "--short", "-q", "HEAD"]);
    const current = currentResult.code === 0 && currentResult.stdout.trim() !== "" ? currentResult.stdout.trim() : undefined;
    const def = await this.defaultBranchRef(directory);
    const branch: { current?: string; default?: string } = {};
    if (current !== undefined) branch.current = current;
    if (def !== undefined) branch.default = def.name;
    this.noteBranch(directory, current);
    return { provider: "git", branch };
  }

  async base(directory: string): Promise<VcsBaseInfo | null> {
    assertDirectory(directory);
    if (!(await isGitRepo(directory))) return null;
    const def = await this.defaultBranchRef(directory);
    if (def !== undefined) {
      return { name: def.name, ref: def.ref, source: "default" };
    }
    const reflog = await runGit(directory, ["reflog", "show", "--format=%H", "--max-count=100", "HEAD"]);
    if (reflog.code !== 0) return null;
    const shas = reflog.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const earliest = shas[shas.length - 1];
    if (earliest === undefined) return null;
    const currentResult = await runGit(directory, ["symbolic-ref", "--short", "-q", "HEAD"]);
    const current = currentResult.code === 0 && currentResult.stdout.trim() !== "" ? currentResult.stdout.trim() : "HEAD";
    return { name: current, ref: earliest, source: "reflog" };
  }

  private async defaultBranchRef(directory: string): Promise<{ name: string; ref: string } | undefined> {
    const originHead = await runGit(directory, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
    if (originHead.code === 0) {
      const full = originHead.stdout.trim();
      if (full !== "") {
        const name = full.includes("/") ? full.slice(full.indexOf("/") + 1) : full;
        const sha = await runGit(directory, ["rev-parse", "--verify", `refs/remotes/origin/${name}`]);
        if (sha.code === 0 && sha.stdout.trim() !== "") {
          return { name, ref: sha.stdout.trim() };
        }
      }
    }
    for (const candidate of ["main", "master"]) {
      const check = await runGit(directory, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
      if (check.code === 0) {
        const sha = await runGit(directory, ["rev-parse", "--verify", `refs/heads/${candidate}`]);
        if (sha.code === 0 && sha.stdout.trim() !== "") {
          return { name: candidate, ref: sha.stdout.trim() };
        }
      }
    }
    return undefined;
  }

  async branch(directory: string, search?: string, limit?: number): Promise<string[]> {
    assertDirectory(directory);
    if (!(await isGitRepo(directory))) return [];
    const result = await runGit(directory, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]);
    if (result.code !== 0) return [];
    const max = Math.max(1, Math.min(1000, Math.floor(limit ?? 100)));
    const needle = (search ?? "").trim().toLowerCase();
    const names = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.endsWith("/HEAD"))
      .filter((line) => needle === "" || line.toLowerCase().includes(needle));
    const unique = [...new Set(names)];
    unique.sort((a, b) => {
      if (needle !== "") {
        const aStarts = a.toLowerCase().startsWith(needle) ? 0 : 1;
        const bStarts = b.toLowerCase().startsWith(needle) ? 0 : 1;
        if (aStarts !== bStarts) return aStarts - bStarts;
      }
      return a.localeCompare(b);
    });
    return unique.slice(0, max);
  }

  async status(directory: string): Promise<VcsFileStatus[]> {
    assertDirectory(directory);
    if (!(await isGitRepo(directory))) return [];
    const porcelain = await runGit(directory, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (porcelain.code !== 0) return [];
    const entries = parsePorcelainZ(porcelain.stdout);
    const working = parseNumstat((await runGit(directory, ["diff", "--numstat", "--no-renames"])).stdout);
    const staged = parseNumstat((await runGit(directory, ["diff", "--cached", "--numstat", "--no-renames"])).stdout);
    const statusMap = new Map<string, "added" | "deleted" | "modified">();
    const untrackedSet = new Set<string>();
    for (const entry of entries) {
      statusMap.set(entry.file, statusFromCode(entry.code));
      if (entry.untracked) untrackedSet.add(entry.file);
    }
    const files = new Set<string>([...statusMap.keys(), ...working.keys(), ...staged.keys()]);
    const out: VcsFileStatus[] = [];
    for (const file of files) {
      const status = statusMap.get(file) ?? "modified";
      const w = working.get(file);
      const s = staged.get(file);
      let additions = (w?.additions ?? 0) + (s?.additions ?? 0);
      let deletions = (w?.deletions ?? 0) + (s?.deletions ?? 0);
      if (untrackedSet.has(file) && additions === 0 && deletions === 0) {
        additions = safeLineCount(path.resolve(directory, file));
      }
      out.push({ file, additions: safeInt(additions), deletions: safeInt(deletions), status });
    }
    out.sort((a, b) => a.file.localeCompare(b.file));
    return out;
  }

  async diff(directory: string, opts: VcsDiffOptions): Promise<V2FileDiff[]> {
    assertDirectory(directory);
    if (!(await isGitRepo(directory))) return [];
    const context = Math.max(0, Math.min(200, Math.floor(opts.context ?? 3)));
    const common = ["diff", "--no-color", "--no-ext-diff", "--no-renames", `--unified=${context}`];
    let patch = "";

    if (opts.mode === "working") {
      patch = await git(directory, common);
    } else if (opts.mode === "staged") {
      patch = await git(directory, [...common, "--cached"]);
    } else if (opts.mode === "branch" || opts.mode === "committed") {
      let baseRef = opts.base?.trim() ?? "";
      if (baseRef.startsWith("-")) throw new WorkspaceVcsError(400, V2_ERROR_TAGS.invalidRequest, "invalid base ref");
      if (baseRef === "") {
        const base = await this.base(directory);
        baseRef = base?.ref ?? "";
      }
      if (baseRef === "") {
        patch = await git(directory, [...common, "HEAD"]);
      } else {
        const range = opts.mode === "committed" ? `${baseRef}..HEAD` : `${baseRef}...HEAD`;
        const result = await runGit(directory, [...common, range]);
        if (result.code === 0) {
          patch = result.stdout;
        } else {
          // Shallow/no merge-base histories: fall back to a two-dot diff.
          const fallback = await runGit(directory, [...common, `${baseRef}..HEAD`]);
          if (fallback.code !== 0) {
            throw new WorkspaceVcsError(
              400,
              V2_ERROR_TAGS.invalidRequest,
              `git diff failed: ${fallback.stderr.trim() || result.stderr.trim() || `exit ${fallback.code}`}`,
            );
          }
          patch = fallback.stdout;
        }
      }
    } else {
      throw new WorkspaceVcsError(400, V2_ERROR_TAGS.invalidRequest, `unsupported diff mode: ${String(opts.mode)}`);
    }

    const diffs = parseUnifiedPatch(patch);

    if (opts.mode === "working" && opts.untracked !== false) {
      const spo = await runGit(directory, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
      if (spo.code === 0) {
        const untracked = parsePorcelainZ(spo.stdout).filter((e) => e.untracked);
        if (opts.untracked === "folders") {
          const seen = new Set<string>();
          for (const entry of untracked) {
            const folder = entry.file.includes("/") ? entry.file.slice(0, entry.file.indexOf("/")) : entry.file;
            if (seen.has(folder)) continue;
            seen.add(folder);
            diffs.push({ file: folder, patch: "", additions: 0, deletions: 0, status: "added" });
          }
        } else {
          for (const entry of untracked) {
            const built = buildUntrackedPatch(directory, entry.file);
            if (built !== undefined) diffs.push(built);
          }
        }
      }
    }

    diffs.sort((a, b) => a.file.localeCompare(b.file));
    return diffs;
  }

  async init(directory: string, provider?: string): Promise<void> {
    assertDirectory(directory);
    if (provider !== undefined && provider !== "" && provider !== "git") {
      throw new WorkspaceVcsError(501, V2_ERROR_TAGS.notImplemented, `unsupported vcs provider: ${provider}`);
    }
    if (await isGitRepo(directory)) {
      throw new WorkspaceVcsError(409, "ConflictError", "directory is already a git repository");
    }
    const result = await runGit(directory, ["init"]);
    if (result.code !== 0) {
      throw new WorkspaceVcsError(
        503,
        "ServiceUnavailableError",
        `git init failed: ${result.stderr.trim() || `exit ${result.code}`}`,
      );
    }
  }
}
