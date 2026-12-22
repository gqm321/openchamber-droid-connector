/**
 * Track D — Git worktree manager for `/api/worktree*`.
 *
 * Uses `git worktree list --porcelain` as the source of truth, caches the
 * per-project summary list, emits `worktree.updated` on mutation/refresh,
 * and refuses to remove the main repository or any unmanaged directory.
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  genV2Id,
  V2_ERROR_TAGS,
  type V2Envelope,
  type WorktreeManagerLike,
  type WorktreeSummary,
} from "./types.js";

export class WorktreeManagerError extends Error {
  readonly status: number;
  readonly tag: string;
  readonly forceRequired: boolean | undefined;

  constructor(status: number, tag: string, message: string, forceRequired?: boolean) {
    super(message);
    this.name = "WorktreeManagerError";
    this.status = status;
    this.tag = tag;
    this.forceRequired = forceRequired;
  }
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
      { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 30_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
          return;
        }
        const rawCode = (error as NodeJS.ErrnoException & { code?: unknown }).code;
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? error.message,
          code: typeof rawCode === "number" ? rawCode : 1,
        });
      },
    );
  });
}

export interface ParsedWorktree {
  directory: string;
  head?: string;
  branch?: string;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  isMain: boolean;
}

export function parseWorktreePorcelain(stdout: string): ParsedWorktree[] {
  const blocks = stdout
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block !== "");
  const out: ParsedWorktree[] = [];
  for (const [index, block] of blocks.entries()) {
    const record: ParsedWorktree = {
      directory: "",
      bare: false,
      detached: false,
      locked: false,
      prunable: false,
      isMain: index === 0,
    };
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) record.directory = line.slice("worktree ".length).trim();
      else if (line.startsWith("HEAD ")) record.head = line.slice("HEAD ".length).trim();
      else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        record.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "bare") record.bare = true;
      else if (line === "detached") record.detached = true;
      else if (line === "locked" || line.startsWith("locked ")) record.locked = true;
      else if (line === "prunable" || line.startsWith("prunable ")) record.prunable = true;
    }
    if (record.directory !== "") out.push(record);
  }
  return out;
}

export interface WorktreeManagerOptions {
  /** Override the directory under which new worktrees are created. */
  rootDir?: string | undefined;
  /** Resolve an application project ID to its repository directory. */
  resolveProject?: ((projectID: string) => string | undefined | Promise<string | undefined>) | undefined;
  /** Static project ID -> directory map (Phase 2 can populate this). */
  projects?: Map<string, string> | Record<string, string> | undefined;
  /** Alias for `projects`. */
  projectDirectories?: Map<string, string> | Record<string, string> | undefined;
  /** Single-repository fallback used when no explicit resolver/match exists. */
  defaultDirectory?: string | undefined;
  emitV2Event?: ((directory: string, event: V2Envelope) => void) | undefined;
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isSubPath(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function sanitizeName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+/, "")
    .replace(/[-.]+$/, "");
  if (cleaned === "" || cleaned === "." || cleaned === "..") return "worktree";
  return cleaned.slice(0, 60);
}

export class WorktreeManager implements WorktreeManagerLike {
  private readonly rootDir: string;
  private readonly resolveProjectFn: ((projectID: string) => string | undefined | Promise<string | undefined>) | undefined;
  private readonly projects = new Map<string, string>();
  private readonly defaultDirectory: string | undefined;
  private readonly emit: ((directory: string, event: V2Envelope) => void) | undefined;
  private readonly cache = new Map<string, WorktreeSummary[]>();

  constructor(opts: WorktreeManagerOptions = {}) {
    this.rootDir =
      opts.rootDir?.trim() ||
      process.env.OCDROID_WORKTREE_DIR?.trim() ||
      path.join(homedir(), ".local", "share", "opencode-droid", "worktrees");
    this.resolveProjectFn = opts.resolveProject;
    this.defaultDirectory = opts.defaultDirectory;
    this.emit = opts.emitV2Event;
    const staticMaps = [opts.projects, opts.projectDirectories];
    for (const source of staticMaps) {
      if (source === undefined) continue;
      if (source instanceof Map) {
        for (const [id, directory] of source.entries()) this.projects.set(id, directory);
      } else {
        for (const [id, directory] of Object.entries(source)) this.projects.set(id, directory);
      }
    }
  }

  /** Register or update a projectID → repository directory association. */
  registerProject(projectID: string, directory: string): void {
    this.projects.set(projectID, directory);
    this.cache.delete(projectID);
  }

  private async resolveProjectDirectory(projectID: string): Promise<string> {
    if (typeof projectID !== "string" || projectID.trim() === "") {
      throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "projectID is required");
    }
    let directory = this.projects.get(projectID);
    if (directory === undefined && this.resolveProjectFn !== undefined) {
      directory = await this.resolveProjectFn(projectID);
    }
    if (directory === undefined && path.isAbsolute(projectID) && existsSync(projectID)) {
      directory = projectID;
    }
    if (directory === undefined && this.defaultDirectory !== undefined) {
      directory = this.defaultDirectory;
    }
    if (directory === undefined) {
      throw new WorktreeManagerError(404, V2_ERROR_TAGS.notFound, `project not found: ${projectID}`);
    }
    let st;
    try {
      st = statSync(directory);
    } catch {
      throw new WorktreeManagerError(404, V2_ERROR_TAGS.notFound, `project directory not found: ${directory}`);
    }
    if (!st.isDirectory()) {
      throw new WorktreeManagerError(404, V2_ERROR_TAGS.notFound, `project directory is not a directory: ${directory}`);
    }
    return canonicalPath(directory);
  }

  private async gitWorktreeList(projectDir: string): Promise<ParsedWorktree[]> {
    const result = await runGit(projectDir, ["worktree", "list", "--porcelain"]);
    if (result.code !== 0) {
      throw new WorktreeManagerError(
        400,
        V2_ERROR_TAGS.invalidRequest,
        `not a git repository: ${result.stderr.trim() || projectDir}`,
      );
    }
    const parsed = parseWorktreePorcelain(result.stdout);
    if (parsed.length === 0) {
      throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "git returned no worktrees");
    }
    for (const record of parsed) record.directory = canonicalPath(record.directory);
    return parsed;
  }

  private toSummaries(records: ParsedWorktree[]): WorktreeSummary[] {
    return records
      .filter((r) => !r.isMain)
      .map((r): WorktreeSummary => ({ directory: r.directory }));
  }

  private async scanAndCache(projectID: string, projectDir: string): Promise<{ records: ParsedWorktree[]; summaries: WorktreeSummary[] }> {
    const records = await this.gitWorktreeList(projectDir);
    const summaries = this.toSummaries(records);
    this.cache.set(projectID, summaries);
    return { records, summaries };
  }

  private emitUpdated(projectID: string, locationDirectory: string): void {
    if (this.emit === undefined) return;
    const envelope: V2Envelope = {
      id: genV2Id("evt"),
      created: Date.now(),
      type: "worktree.updated",
      location: { directory: locationDirectory },
      data: { projectID },
    };
    this.emit(locationDirectory, envelope);
  }

  async list(projectID: string): Promise<WorktreeSummary[]> {
    const cached = this.cache.get(projectID);
    if (cached !== undefined) return cached.map((s) => ({ ...s }));
    const projectDir = await this.resolveProjectDirectory(projectID);
    const { summaries } = await this.scanAndCache(projectID, projectDir);
    return summaries.map((s) => ({ ...s }));
  }

  async create(input: {
    projectID: string;
    from?: string | undefined;
    branch?: string | undefined;
    directory?: string | undefined;
    name?: string | undefined;
  }): Promise<{ directory: string }> {
    const projectID = input.projectID;
    const projectDir = await this.resolveProjectDirectory(projectID);
    const records = await this.gitWorktreeList(projectDir);
    const mainRecord = records.find((r) => r.isMain) ?? records[0]!;
    const mainDir = canonicalPath(mainRecord.directory);

    const rawName =
      (typeof input.name === "string" && input.name.trim() !== "" ? input.name : undefined) ??
      (typeof input.branch === "string" && input.branch.trim() !== "" ? input.branch : undefined) ??
      `worktree-${Date.now().toString(36)}`;
    const baseSlug = sanitizeName(rawName);

    let branch: string;
    if (input.branch !== undefined && input.branch.trim() !== "") {
      branch = input.branch.trim();
      if (branch.startsWith("-") || /[\s\0]/.test(branch)) {
        throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "invalid branch name");
      }
      const check = await runGit(mainDir, ["check-ref-format", "--branch", branch]);
      if (check.code !== 0) {
        throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, `invalid branch name: ${branch}`);
      }
    } else {
      const branchBase = `oc/${baseSlug}`;
      branch = branchBase;
      let suffix = 2;
      while ((await runGit(mainDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0) {
        branch = `${branchBase}-${suffix}`;
        suffix++;
        if (suffix > 10_000) {
          branch = `${branchBase}-${randomBytes(3).toString("hex")}`;
          break;
        }
      }
    }
    const branchExists = (await runGit(mainDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;

    let directory: string;
    if (input.directory !== undefined && input.directory.trim() !== "") {
      if (!path.isAbsolute(input.directory)) {
        throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "directory must be an absolute path");
      }
      directory = path.resolve(input.directory);
      if (isSubPath(mainDir, directory) || canonicalPath(path.dirname(directory)) === mainDir) {
        throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "worktree directory cannot be the main repository");
      }
      if (existsSync(directory)) {
        let nonEmpty = true;
        try {
          nonEmpty = !statSync(directory).isDirectory() || readdirSync(directory).length > 0;
        } catch {
          nonEmpty = true;
        }
        if (nonEmpty) {
          throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, `directory already exists: ${directory}`);
        }
      } else {
        mkdirSync(path.dirname(directory), { recursive: true });
      }
    } else {
      const projectHash = createHash("sha1").update(mainDir).digest("hex").slice(0, 12);
      const baseDir = path.join(this.rootDir, projectHash);
      mkdirSync(baseDir, { recursive: true });
      let candidate = path.join(baseDir, baseSlug);
      let n = 2;
      while (existsSync(candidate)) {
        candidate = path.join(baseDir, `${baseSlug}-${n}`);
        n++;
      }
      directory = candidate;
    }

    let fromRef: string | undefined;
    if (input.from !== undefined && input.from.trim() !== "") {
      const rawFrom = input.from.trim();
      if (rawFrom.startsWith("-")) {
        throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "invalid from reference");
      }
      if (path.isAbsolute(rawFrom) && existsSync(rawFrom) && statSync(rawFrom).isDirectory()) {
        const head = await runGit(rawFrom, ["rev-parse", "HEAD"]);
        if (head.code !== 0) {
          throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, `from directory is not a git checkout: ${rawFrom}`);
        }
        fromRef = head.stdout.trim();
      } else {
        fromRef = rawFrom;
      }
    }

    const args = ["worktree", "add"];
    if (branchExists) {
      if (fromRef !== undefined) {
        // Checking out an existing branch cannot also select a new start point.
        throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, `branch already exists: ${branch}`);
      }
      args.push(directory, branch);
    } else {
      args.push("-b", branch, directory);
      if (fromRef !== undefined) args.push(fromRef);
    }

    // Git refuses to create a worktree inside the main repository working tree.
    if (existsSync(directory) && isSubPath(mainDir, canonicalPath(directory))) {
      throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "worktree directory is inside the main repository");
    }

    const result = await runGit(mainDir, args);
    if (result.code !== 0) {
      throw new WorktreeManagerError(
        400,
        V2_ERROR_TAGS.invalidRequest,
        `git worktree add failed: ${result.stderr.trim() || `exit ${result.code}`}`,
      );
    }
    const canonical = canonicalPath(directory);
    await this.scanAndCache(projectID, projectDir);
    this.emitUpdated(projectID, mainDir);
    return { directory: canonical };
  }

  async remove(projectID: string, directory: string, force: boolean): Promise<void> {
    if (typeof directory !== "string" || directory.trim() === "") {
      throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "directory is required");
    }
    if (!path.isAbsolute(directory)) {
      throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "directory must be an absolute path");
    }
    const projectDir = await this.resolveProjectDirectory(projectID);
    const records = await this.gitWorktreeList(projectDir);
    const mainRecord = records.find((r) => r.isMain) ?? records[0]!;
    const mainDir = canonicalPath(mainRecord.directory);
    const requestedCanonical = canonicalPath(directory);
    if (requestedCanonical === mainDir || isSubPath(mainDir, requestedCanonical)) {
      throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "refusing to remove the main repository worktree");
    }
    const target = records.find((r) => !r.isMain && canonicalPath(r.directory) === requestedCanonical);
    if (target === undefined) {
      throw new WorktreeManagerError(400, V2_ERROR_TAGS.invalidRequest, "directory is not a managed worktree for this project");
    }
    const args = ["worktree", "remove"];
    if (force === true) args.push("--force");
    args.push(target.directory);
    const result = await runGit(mainDir, args);
    if (result.code !== 0) {
      const stderr = result.stderr.trim();
      const dirty = /use --force|modified or untracked|contains modified/i.test(stderr);
      throw new WorktreeManagerError(
        400,
        "WorktreeError",
        `git worktree remove failed: ${stderr || `exit ${result.code}`}`,
        dirty ? true : undefined,
      );
    }
    await runGit(mainDir, ["worktree", "prune"]);
    await this.scanAndCache(projectID, projectDir);
    this.emitUpdated(projectID, mainDir);
  }

  async refresh(projectID: string): Promise<void> {
    const projectDir = await this.resolveProjectDirectory(projectID);
    const records = await this.gitWorktreeList(projectDir);
    const mainRecord = records.find((r) => r.isMain) ?? records[0]!;
    await this.scanAndCache(projectID, projectDir);
    this.emitUpdated(projectID, canonicalPath(mainRecord.directory));
  }
}
