/**
 * Track D routes: `/api/fs/*`, `/api/experimental/fs/*`, `/api/vcs/*`,
 * `/api/worktree*`, `/api/experimental/usage/limits` and
 * `/api/experimental/session/:id/context/usage`.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  V2_ERROR_TAGS,
  type V2Context,
  type V2SubRouter,
  type WorktreeManagerLike,
} from "./types.js";
import {
  WorkspaceFs,
  WorkspaceFsError,
  type ReadFileResult,
} from "./workspace-fs.js";
import { WorkspaceVcs, WorkspaceVcsError } from "./workspace-vcs.js";
import { WorktreeManagerError } from "./worktree.js";
import {
  FactoryUsageClient,
  UsageError,
  buildContextUsage,
} from "./usage.js";

class WorkspaceRouteError extends Error {
  readonly status: number;
  readonly tag: string;

  constructor(status: number, tag: string, message: string) {
    super(message);
    this.name = "WorkspaceRouteError";
    this.status = status;
    this.tag = tag;
  }
}

function badRequest(message: string): never {
  throw new WorkspaceRouteError(400, V2_ERROR_TAGS.invalidRequest, message);
}

export interface WorkspaceRoutesOptions {
  fs?: WorkspaceFs | undefined;
  vcs?: WorkspaceVcs | undefined;
  worktrees?: WorktreeManagerLike | undefined;
  usage?: FactoryUsageClient | undefined;
  /** Alias for `usage`. */
  factoryUsage?: FactoryUsageClient | undefined;
  debounceMs?: number | undefined;
  fetch?: typeof fetch | undefined;
  getApiKey?: (() => string | null | undefined) | undefined;
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
}

export type WorkspaceRoutesHandler = V2SubRouter & {
  fs: WorkspaceFs;
  vcs: WorkspaceVcs;
  closeWatchers(): void;
  dispose(): void;
};

export interface WorkspaceRouterBundle {
  handle: V2SubRouter;
  fs: WorkspaceFs;
  vcs: WorkspaceVcs;
  closeWatchers(): void;
  dispose(): void;
}

function errorStatus(err: unknown): { status: number; tag: string; message: string } | undefined {
  if (
    err instanceof WorkspaceFsError ||
    err instanceof WorkspaceVcsError ||
    err instanceof WorktreeManagerError ||
    err instanceof UsageError ||
    err instanceof WorkspaceRouteError
  ) {
    return { status: err.status, tag: err.tag, message: err.message };
  }
  if (err instanceof SyntaxError) {
    return { status: 400, tag: V2_ERROR_TAGS.invalidRequest, message: "invalid JSON body" };
  }
  return undefined;
}

function sendRouteError(ctx: V2Context, res: ServerResponse, err: unknown): void {
  const known = errorStatus(err);
  if (known !== undefined) {
    ctx.sendError(res, known.status, known.tag, known.message);
    return;
  }
  ctx.sendError(res, 500, "UnknownError", err instanceof Error ? err.message : String(err));
}

function decodePathPart(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw badRequest("invalid URL encoding");
  }
}

function asObject(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    badRequest("request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim() === "") badRequest(`${key} is required`);
  return value;
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") badRequest(`${key} must be a string`);
  return value;
}

function parseOptionalInt(raw: string | null, name: string, min = 1): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || !/^-?\d+$/.test(trimmed)) badRequest(`${name} must be an integer`);
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min) badRequest(`${name} must be an integer >= ${min}`);
  return value;
}

function sendReadResult(res: ServerResponse, method: string, result: ReadFileResult): void {
  res.writeHead(result.status, result.headers);
  if (method === "HEAD" || result.status === 304) {
    res.end();
    return;
  }
  res.end(result.bytes);
}

export function createWorkspaceRoutes(
  ctx: V2Context,
  opts: WorkspaceRoutesOptions = {},
): WorkspaceRoutesHandler {
  const fs = opts.fs ?? new WorkspaceFs({ emitV2Event: ctx.emitV2Event, debounceMs: opts.debounceMs });
  const vcs = opts.vcs ?? new WorkspaceVcs({ emitV2Event: ctx.emitV2Event });
  const usageClient =
    opts.usage ??
    opts.factoryUsage ??
    new FactoryUsageClient({
      fetch: opts.fetch,
      getApiKey: opts.getApiKey,
      now: opts.now,
      ttlMs: opts.ttlMs,
    });
  const worktrees = (opts.worktrees ?? ctx.worktrees) as WorktreeManagerLike | undefined;

  const handle: V2SubRouter = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
    method: string,
    directory: string,
  ): Promise<boolean> => {
    try {
      // ---------------- File system ----------------
      if (method === "GET" && path === "/api/fs/list") {
        const inputPath = url.searchParams.get("path") ?? undefined;
        const data = fs.list(directory, inputPath === "" ? undefined : inputPath);
        ctx.sendJson(res, 200, { location: { directory }, data });
        return true;
      }
      if (method === "GET" && path === "/api/fs/find") {
        const query = url.searchParams.get("query");
        if (query === null) badRequest("query is required");
        const typeRaw = url.searchParams.get("type");
        if (typeRaw !== null && typeRaw !== "" && typeRaw !== "file" && typeRaw !== "directory") {
          badRequest("type must be file or directory");
        }
        const type = typeRaw === "file" || typeRaw === "directory" ? typeRaw : undefined;
        const limit = parseOptionalInt(url.searchParams.get("limit"), "limit");
        const data = await fs.find(directory, { query, type, limit });
        ctx.sendJson(res, 200, { location: { directory }, data });
        return true;
      }
      const fsReadPrefixes = ["/api/fs/read/", "/api/experimental/fs/read/"];
      for (const prefix of fsReadPrefixes) {
        if ((method === "GET" || method === "HEAD") && path.startsWith(prefix)) {
          const raw = decodePathPart(path.slice(prefix.length));
          const result = fs.read(directory, raw, {
            range: req.headers.range,
            ifNoneMatch: req.headers["if-none-match"] as string | undefined,
            ifModifiedSince: req.headers["if-modified-since"] as string | undefined,
          });
          sendReadResult(res, method, result);
          return true;
        }
      }
      if (method === "POST" && path === "/api/experimental/fs/write") {
        const inputPath = url.searchParams.get("path");
        if (inputPath === null || inputPath === "") badRequest("path query parameter is required");
        const bytes = await ctx.readRawBody(req);
        const data = fs.write(directory, inputPath, bytes);
        ctx.sendJson(res, 200, { location: { directory }, data });
        return true;
      }
      if ((method === "POST" || method === "DELETE") && path === "/api/experimental/fs/watch") {
        const body = asObject(await ctx.readJsonBody(req));
        const watchPath = requireString(body, "path");
        if (method === "POST") fs.watch(directory, watchPath);
        else fs.unwatch(directory, watchPath);
        ctx.sendEmpty(res, 204);
        return true;
      }

      // ---------------- Git VCS ----------------
      if (method === "GET" && path === "/api/vcs") {
        const data = await vcs.info(directory);
        ctx.sendJson(res, 200, { location: { directory }, data });
        return true;
      }
      if (method === "GET" && path === "/api/vcs/base") {
        const data = await vcs.base(directory);
        ctx.sendJson(res, 200, { location: { directory }, data });
        return true;
      }
      if (method === "GET" && path === "/api/vcs/branch") {
        const search = url.searchParams.get("search") ?? undefined;
        const limit = parseOptionalInt(url.searchParams.get("limit"), "limit");
        const data = await vcs.branch(directory, search, limit);
        ctx.sendJson(res, 200, { location: { directory }, data });
        return true;
      }
      if (method === "GET" && path === "/api/vcs/status") {
        const data = await vcs.status(directory);
        ctx.sendJson(res, 200, { location: { directory }, data });
        return true;
      }
      if (method === "GET" && path === "/api/vcs/diff") {
        const modeRaw = url.searchParams.get("mode");
        if (modeRaw === null || modeRaw === "") badRequest("mode is required");
        if (modeRaw !== "working" && modeRaw !== "staged" && modeRaw !== "branch" && modeRaw !== "committed") {
          badRequest("mode must be working, staged or branch");
        }
        const base = url.searchParams.get("base") ?? undefined;
        const context = parseOptionalInt(url.searchParams.get("context"), "context", 0);
        const untrackedRaw = url.searchParams.get("untracked");
        let untracked: boolean | "files" | "folders" | undefined;
        if (untrackedRaw === null) untracked = undefined;
        else if (untrackedRaw === "true" || untrackedRaw === "1") untracked = true;
        else if (untrackedRaw === "false" || untrackedRaw === "0") untracked = false;
        else if (untrackedRaw === "files" || untrackedRaw === "folders") untracked = untrackedRaw;
        else badRequest("untracked must be true, false, files or folders");
        const data = await vcs.diff(directory, {
          mode: modeRaw,
          base,
          context: context ?? 3,
          untracked,
        });
        ctx.sendJson(res, 200, { location: { directory }, data });
        return true;
      }
      if (method === "POST" && path === "/api/vcs/init") {
        const provider = url.searchParams.get("provider") ?? undefined;
        await vcs.init(directory, provider);
        ctx.sendEmpty(res, 204);
        return true;
      }

      // ---------------- Worktrees ----------------
      if (path === "/api/worktree" || path === "/api/worktree/refresh") {
        if (worktrees === undefined) {
          ctx.sendError(res, 501, V2_ERROR_TAGS.notImplemented, "worktree manager is not configured");
          return true;
        }
        if (method === "GET" && path === "/api/worktree") {
          const projectID = url.searchParams.get("projectID");
          if (projectID === null || projectID === "") badRequest("projectID is required");
          const data = await worktrees.list(projectID);
          ctx.sendJson(res, 200, data);
          return true;
        }
        if (method === "POST" && path === "/api/worktree") {
          const body = asObject(await ctx.readJsonBody(req));
          const projectID = requireString(body, "projectID");
          const from = optionalString(body, "from");
          const branch = optionalString(body, "branch");
          const wtDirectory = optionalString(body, "directory");
          const name = optionalString(body, "name");
          const input: { projectID: string; from?: string; branch?: string; directory?: string; name?: string } = {
            projectID,
          };
          if (from !== undefined) input.from = from;
          if (branch !== undefined) input.branch = branch;
          if (wtDirectory !== undefined) input.directory = wtDirectory;
          if (name !== undefined) input.name = name;
          const data = await worktrees.create(input);
          ctx.sendJson(res, 200, { directory: data.directory });
          return true;
        }
        if (method === "DELETE" && path === "/api/worktree") {
          const body = asObject(await ctx.readJsonBody(req));
          const projectID = requireString(body, "projectID");
          const wtDirectory = requireString(body, "directory");
          const forceRaw = body.force;
          if (forceRaw !== undefined && typeof forceRaw !== "boolean") badRequest("force must be a boolean");
          const force = forceRaw === true;
          await worktrees.remove(projectID, wtDirectory, force);
          ctx.sendEmpty(res, 204);
          return true;
        }
        if (method === "POST" && path === "/api/worktree/refresh") {
          const body = asObject(await ctx.readJsonBody(req));
          const projectID = requireString(body, "projectID");
          await worktrees.refresh(projectID);
          ctx.sendEmpty(res, 204);
          return true;
        }
      }

      // ---------------- Context usage / Factory limits ----------------
      const usageMatch = /^\/api\/experimental\/session\/([^/]+)\/context\/usage$/.exec(path);
      if (method === "GET" && usageMatch !== null) {
        const sessionID = decodePathPart(usageMatch[1] ?? "");
        const topItems = parseOptionalInt(url.searchParams.get("topItems"), "topItems");
        const includeRaw = url.searchParams.get("includeText");
        if (includeRaw !== null && includeRaw !== "" && includeRaw !== "true" && includeRaw !== "false") {
          badRequest("includeText must be true or false");
        }
        const data = await buildContextUsage(ctx, sessionID, {
          topItems,
          includeText: includeRaw === "true",
        });
        ctx.sendJson(res, 200, { data });
        return true;
      }
      if (method === "GET" && path === "/api/experimental/usage/limits") {
        const data = await usageClient.getLimits();
        ctx.sendJson(res, 200, { location: { directory }, data });
        return true;
      }

      return false;
    } catch (err) {
      if (err instanceof WorkspaceFsError && err.status === 416) {
        const contentRange = (err as WorkspaceFsError & { contentRange?: string }).contentRange;
        res.writeHead(416, {
          "Content-Type": "text/plain; charset=utf-8",
          ...(contentRange !== undefined ? { "Content-Range": contentRange } : {}),
        });
        res.end(err.message);
        return true;
      }
      sendRouteError(ctx, res, err);
      return true;
    }
  };

  const handler = handle as WorkspaceRoutesHandler;
  handler.fs = fs;
  handler.vcs = vcs;
  handler.closeWatchers = () => fs.closeAllWatchers();
  handler.dispose = () => fs.closeAllWatchers();
  return handler;
}

/** Bundle form useful to Phase 2/server shutdown wiring. */
export function createWorkspaceRouter(ctx: V2Context, opts: WorkspaceRoutesOptions = {}): WorkspaceRouterBundle {
  const routes = createWorkspaceRoutes(ctx, opts);
  return {
    handle: routes,
    fs: routes.fs,
    vcs: routes.vcs,
    closeWatchers: routes.closeWatchers,
    dispose: routes.dispose,
  };
}

export default createWorkspaceRoutes;
