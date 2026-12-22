/**
 * Track D contract tests — workspace FS, Git VCS, worktrees, context usage and
 * Factory limits. Runs real HTTP against a real temporary git repository and
 * validates every success payload (and SSE frame) against the OpenAPI 2.6.6
 * component schemas via v26-contract-harness.ts.
 *
 *   npx tsx contrib/v26-track-d.test.ts
 */

import { execFileSync } from "node:child_process";
import { createServer, type AddressInfo, type Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  assertMatchesSchema,
  assertMatchesV2Event,
} from "./v26-contract-harness.js";
import { createV2Context, createV2Router } from "../src/v2/router.js";
import {
  directoryOf,
  type SessionManagerLike,
  type V2Catalog,
  type V2Context,
  type V2Envelope,
  type WorktreeManagerLike,
} from "../src/v2/types.js";
import { createWorkspaceRoutes, createWorkspaceRouter } from "../src/v2/routes-workspace.js";
import { WorkspaceFs } from "../src/v2/workspace-fs.js";
import { WorkspaceVcs } from "../src/v2/workspace-vcs.js";
import { WorktreeManager } from "../src/v2/worktree.js";
import { FactoryUsageClient } from "../src/v2/usage.js";
import type { OCMessageWithParts } from "../src/types.js";

let checks = 0;
let failures = 0;

function ok(name: string, cond: boolean, detail = ""): void {
  checks++;
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failures++;
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title: string): void {
  console.log(`\n— ${title} —`);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

interface HttpResult {
  status: number;
  headers: Headers;
  body: Buffer;
  text: string;
  json: unknown;
}

interface TestServer {
  baseUrl: string;
  server: Server;
  ctx: V2Context;
  routes: ReturnType<typeof createWorkspaceRoutes>;
  close(): Promise<void>;
}

async function startTestServer(repoDir: string, mockSessions: SessionManagerLike, catalog: V2Catalog, worktrees: WorktreeManagerLike, events: V2Envelope[], options: Parameters<typeof createWorkspaceRoutes>[1]): Promise<TestServer> {
  const ctx = createV2Context({
    defaultDirectory: repoDir,
    serverUrl: "http://127.0.0.1",
    password: "",
    sessions: mockSessions,
    getCatalog: async () => catalog,
    emitV2Event: (_directory, event) => {
      events.push(event);
    },
    worktrees,
  });
  const routes = createWorkspaceRoutes(ctx, options);
  ctx.subRouters.push(routes);
  const router = createV2Router(ctx);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const reqPath = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    const directory = directoryOf(url, req, repoDir);
    router.handle(req, res, url, reqPath, method, directory).catch((err: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ _tag: "UnknownError", message: err instanceof Error ? err.message : String(err) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    server,
    ctx,
    routes,
    close: () =>
      new Promise<void>((resolve) => {
        routes.closeWatchers();
        server.close(() => resolve());
      }),
  };
}

async function http(
  baseUrl: string,
  method: string,
  urlPath: string,
  opts: { json?: unknown; body?: Uint8Array | string; headers?: Record<string, string> } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: BodyInit | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.body !== undefined) {
    body = typeof opts.body === "string" ? opts.body : (opts.body as Uint8Array<ArrayBuffer>);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let json: unknown = undefined;
  if ((res.headers.get("content-type") ?? "").includes("application/json") && text !== "") {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: res.status, headers: res.headers, body: buf, text, json };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function assertEnvelopeLocationData(body: unknown, schemaName: string): Record<string, unknown> {
  if (!isRecord(body)) throw new Error(`expected object envelope, got ${JSON.stringify(body)}`);
  const keys = Object.keys(body).sort().join(",");
  ok(`envelope has only location,data (${schemaName})`, keys === "data,location", keys);
  assertMatchesSchema("Location.PublicRef", body.location);
  if (schemaName !== "") assertMatchesSchema(schemaName, body.data);
  return body;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(25);
  }
  return predicate();
}

async function main(): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), "oc-v26-track-d-"));
  const repo = path.join(root, "repo");
  const outside = path.join(root, "outside");
  const plain = path.join(root, "plain");
  const worktreeRoot = path.join(root, "worktrees");
  mkdirSync(repo, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(plain, { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });

  let server: TestServer | undefined;
  try {
    // --- prepare a real git repository ---
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "track-d@example.test"]);
    git(repo, ["config", "user.name", "Track D"]);
    git(repo, ["config", "commit.gpgsign", "false"]);
    writeFileSync(path.join(repo, "README.md"), "# Track D repo\n\nhello world\n");
    mkdirSync(path.join(repo, "sub"), { recursive: true });
    writeFileSync(path.join(repo, "sub", "file.txt"), "nested content\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "initial commit"]);
    writeFileSync(path.join(outside, "secret.txt"), "top secret\n");

    // --- mock session manager / catalog ---
    const sessionID = "ses_trackd123";
    const messages: OCMessageWithParts[] = [
      {
        info: {
          id: "msg_user1",
          sessionID,
          role: "user",
          time: { created: 1_700_000_000_000 },
          agent: "build",
          model: { providerID: "droid", modelID: "track-d-model" },
        },
        parts: [
          {
            id: "prt_user1",
            sessionID,
            messageID: "msg_user1",
            type: "text",
            text: "hello",
          },
          {
            id: "prt_compaction1",
            sessionID,
            messageID: "msg_user1",
            type: "compaction",
            auto: true,
          },
        ],
      },
      {
        info: {
          id: "msg_asst1",
          sessionID,
          role: "assistant",
          time: { created: 1_700_000_000_100, completed: 1_700_000_000_500 },
          parentID: "msg_user1",
          modelID: "track-d-model",
          providerID: "droid",
          mode: "build",
          path: { cwd: repo, root: repo },
          cost: 0.01,
          tokens: { input: 1000, output: 120, reasoning: 20, cache: { read: 200, write: 50 } },
          finish: "stop",
        },
        parts: [
          {
            id: "prt_asst1",
            sessionID,
            messageID: "msg_asst1",
            type: "text",
            text: "hi",
            time: { start: 1_700_000_000_100, end: 1_700_000_000_500 },
          },
          {
            id: "prt_file1",
            sessionID,
            messageID: "msg_asst1",
            type: "file",
            mime: "image/png",
            filename: "pixel.png",
            url: "data:image/png;base64,AAECAw==",
          },
        ],
      },
    ];
    const managedSession = {
      info: {
        id: sessionID,
        projectID: "proj-track-d",
        directory: repo,
        title: "Track D session",
        version: "2.6.6",
        time: { created: 1_700_000_000_000, updated: 1_700_000_000_500 },
      },
      status: { type: "idle" as const },
      model: { providerID: "droid", modelID: "track-d-model" },
      agentMode: "build",
      dormant: false,
    };
    const mockSessions = {
      get: (id: string) => (id === sessionID ? managedSession : undefined),
      messages: (id: string) => (id === sessionID ? messages : undefined),
      list: () => [],
      listAll: () => [managedSession.info],
      statuses: () => ({}),
      // A client may address the session by the id it supplied at creation.
      resolveAlias: (alias: string) => (alias === "ses_public_alias" ? sessionID : undefined),
    } as unknown as SessionManagerLike;
    const catalog: V2Catalog = {
      providers: [
        {
          id: "droid",
          name: "Factory Droid",
          models: {
            "track-d-model": {
              id: "track-d-model",
              providerID: "droid",
              name: "Track D Model",
              capabilities: { input: { text: true } },
              cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
              limit: { context: 100_000, output: 32_000 },
              variants: {},
            },
          },
        },
      ],
      defaults: { droid: "track-d-model" },
      default: { providerID: "droid", modelID: "track-d-model" },
    };

    const events: V2Envelope[] = [];
    const projectID = "proj-track-d";
    const worktreeManager = new WorktreeManager({
      rootDir: worktreeRoot,
      resolveProject: (id) => (id === projectID ? repo : undefined),
      emitV2Event: (_directory, event) => events.push(event),
    });

    // Factory billing mock (no real network / no real credential used).
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;
    let failFetch = false;
    let lastAuthHeader = "";
    const billingPayload = {
      limits: {
        standard: {
          fiveHour: { usedPercent: 40, windowEnd: "2026-12-21T20:00:00.000Z" },
          weekly: { usedPercent: 100, windowEnd: "2026-12-27T00:00:00.000Z" },
          monthly: { usedPercent: 55, windowEnd: "2027-01-15T00:00:00.000Z" },
        },
        core: {
          fiveHour: { usedPercent: 10, windowEnd: "2026-12-21T20:00:00.000Z" },
        },
      },
      extraUsageBalanceCents: 0,
    };
    const mockFetch: typeof fetch = async (_input, init) => {
      fetchCount++;
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      lastAuthHeader = headers.get("authorization") ?? "";
      if (failFetch) throw new TypeError("simulated network failure");
      return new Response(JSON.stringify(billingPayload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const factoryClient = new FactoryUsageClient({
      fetch: mockFetch,
      getApiKey: () => "fk-test-secret-not-logged",
      now: () => nowMs,
    });

    server = await startTestServer(repo, mockSessions, catalog, worktreeManager, events, {
      fs: new WorkspaceFs({ emitV2Event: (_directory, event) => events.push(event), debounceMs: 40 }),
      vcs: new WorkspaceVcs({ emitV2Event: (_directory, event) => events.push(event) }),
      usage: factoryClient,
    });
    const base = server.baseUrl;
    const loc = `location%5Bdirectory%5D=${encodeURIComponent(repo)}`;

    // =================================================================
    section("Workspace FS: list / read / ETag / Range / write / find");
    // =================================================================
    {
      const list = await http(base, "GET", `/api/fs/list?${loc}`);
      ok("GET /api/fs/list returns 200", list.status === 200, `${list.status} ${list.text}`);
      const env = assertEnvelopeLocationData(list.json, "");
      const entries = env.data as Array<{ path: string; type: string }>;
      ok("list root contains README.md and sub/", entries.some((e) => e.path === "README.md" && e.type === "file") && entries.some((e) => e.path === "sub" && e.type === "directory"));
      for (const entry of entries) assertMatchesSchema("FileSystem.Entry", entry);

      const subList = await http(base, "GET", `/api/fs/list?${loc}&path=sub`);
      ok("GET /api/fs/list?path=sub returns 200", subList.status === 200);
      const subEnv = assertEnvelopeLocationData(subList.json, "");
      const subEntries = subEnv.data as Array<{ path: string; type: string }>;
      ok("sub list path is relative to location root", subEntries.some((e) => e.path === "sub/file.txt" && e.type === "file"));
      for (const entry of subEntries) assertMatchesSchema("FileSystem.Entry", entry);

      const absRead = await http(base, "GET", `/api/fs/read/${encodeURIComponent(path.join(repo, "README.md"))}?${loc}`);
      ok("GET /api/fs/read absolute path returns 200", absRead.status === 200, `${absRead.status} ${absRead.text}`);
      ok("read content matches", absRead.text === readFileSync(path.join(repo, "README.md"), "utf8"));
      const etag = absRead.headers.get("etag") ?? "";
      const lastModified = absRead.headers.get("last-modified") ?? "";
      ok("read returns ETag and Last-Modified", etag !== "" && lastModified !== "", `etag=${etag} lm=${lastModified}`);
      ok("read returns Accept-Ranges", absRead.headers.get("accept-ranges") === "bytes");

      const notModified = await http(base, "GET", `/api/fs/read/${encodeURIComponent(path.join(repo, "README.md"))}?${loc}`, {
        headers: { "If-None-Match": etag },
      });
      ok("If-None-Match returns 304", notModified.status === 304 && notModified.body.length === 0);

      const range = await http(base, "GET", `/api/fs/read/${encodeURIComponent(path.join(repo, "README.md"))}?${loc}`, {
        headers: { Range: "bytes=0-5" },
      });
      ok("Range returns 206 with partial content", range.status === 206 && range.text === "# Trac", `${range.status} ${JSON.stringify(range.text)}`);
      ok("206 Content-Range correct", range.headers.get("content-range") === `bytes 0-5/${readFileSync(path.join(repo, "README.md")).length}`);

      const badRange = await http(base, "GET", `/api/fs/read/${encodeURIComponent(path.join(repo, "README.md"))}?${loc}`, {
        headers: { Range: "bytes=99999-100000" },
      });
      ok("unsatisfiable Range returns 416", badRange.status === 416, `${badRange.status} ${badRange.text}`);

      // traversal / absolute escape / symlink escape
      const traversal = await http(base, "GET", `/api/fs/list?${loc}&path=../outside`);
      ok("list rejects .. traversal with 403", traversal.status === 403 && isRecord(traversal.json) && traversal.json._tag === "ForbiddenError", `${traversal.status} ${traversal.text}`);

      const absoluteEscape = await http(base, "GET", `/api/fs/read/${encodeURIComponent(path.join(outside, "secret.txt"))}?${loc}`);
      ok("read rejects absolute path outside location with 403", absoluteEscape.status === 403, `${absoluteEscape.status} ${absoluteEscape.text}`);

      const escapeLink = path.join(repo, "escape-link");
      symlinkSync(path.join(outside, "secret.txt"), escapeLink);
      const symlinkRead = await http(base, "GET", `/api/fs/read/escape-link?${loc}`);
      ok("read rejects symlink escaping location with 403", symlinkRead.status === 403, `${symlinkRead.status} ${symlinkRead.text}`);
      const traversalWrite = await http(base, "POST", `/api/experimental/fs/write?${loc}&path=../escape.txt`, {
        body: new Uint8Array(Buffer.from("bad")),
      });
      ok("write rejects .. escape with 403", traversalWrite.status === 403, `${traversalWrite.status} ${traversalWrite.text}`);
      unlinkSync(escapeLink);

      const writeRes = await http(base, "POST", `/api/experimental/fs/write?${loc}&path=written%2Fnew.txt`, {
        body: new Uint8Array(Buffer.from("written bytes\n")),
      });
      ok("POST /api/experimental/fs/write returns 200", writeRes.status === 200, `${writeRes.status} ${writeRes.text}`);
      const writeEnv = assertEnvelopeLocationData(writeRes.json, "FileSystem.Write");
      const writtenPath = (writeEnv.data as { path: string }).path;
      ok("write returns absolute path and creates parent directories", path.isAbsolute(writtenPath) && readFileSync(writtenPath, "utf8") === "written bytes\n");

      const findFile = await http(base, "GET", `/api/fs/find?${loc}&query=readme&type=file&limit=10`);
      ok("GET /api/fs/find file returns 200", findFile.status === 200, `${findFile.status} ${findFile.text}`);
      const findEnv = assertEnvelopeLocationData(findFile.json, "");
      const foundFiles = findEnv.data as Array<{ path: string; type: string }>;
      ok("find file finds README.md", foundFiles.some((e) => e.path === "README.md" && e.type === "file"));
      for (const entry of foundFiles) assertMatchesSchema("FileSystem.Entry", entry);

      const findDir = await http(base, "GET", `/api/fs/find?${loc}&query=sub&type=directory&limit=10`);
      ok("GET /api/fs/find directory returns 200", findDir.status === 200);
      const findDirEnv = assertEnvelopeLocationData(findDir.json, "");
      const foundDirs = findDirEnv.data as Array<{ path: string; type: string }>;
      ok("find directory finds sub", foundDirs.some((e) => e.path === "sub" && e.type === "directory"));
      for (const entry of foundDirs) assertMatchesSchema("FileSystem.Entry", entry);

      rmSync(path.join(repo, "written"), { recursive: true, force: true });
    }

    // =================================================================
    section("Workspace FS: find index (cache / TTL / graceful failure)");
    // =================================================================
    {
      mkdirSync(path.join(repo, "deep", "nested"), { recursive: true });
      writeFileSync(path.join(repo, "deep", "nested", "needle.ts"), "export {}\n");
      const freshFs = new WorkspaceFs();
      const nestedData = await freshFs.find(repo, { query: "nested", type: "directory", limit: 10 });
      ok(
        "find derives directory entries from file paths",
        nestedData.some((e) => e.path === "deep/nested" && e.type === "directory"),
        JSON.stringify(nestedData),
      );

      let cachedScans = 0;
      const cachedFs = new WorkspaceFs({
        findIndexTtlMs: 60_000,
        rgFiles: async () => {
          cachedScans++;
          return ["alpha/one.ts", "alpha/two.ts", "beta/three.ts"];
        },
      });
      const firstFind = await cachedFs.find(repo, { query: "one", type: "file" });
      const secondFind = await cachedFs.find(repo, { query: "two", type: "file" });
      ok(
        "find caches the index across requests",
        cachedScans === 1 && firstFind.some((e) => e.path === "alpha/one.ts") && secondFind.some((e) => e.path === "alpha/two.ts"),
        `scans=${cachedScans}`,
      );
      const limited = await cachedFs.find(repo, { query: "", limit: 2 });
      ok("find honours the limit", limited.length === 2, JSON.stringify(limited));

      const failingFs = new WorkspaceFs({
        rgFiles: async () => {
          throw new Error("simulated rg timeout");
        },
      });
      const failedFind = await failingFs.find(repo, { query: "anything" });
      ok("find degrades to an empty list when the scan fails", Array.isArray(failedFind) && failedFind.length === 0, JSON.stringify(failedFind));

      let expiringScans = 0;
      const expiringFs = new WorkspaceFs({
        findIndexTtlMs: 0,
        rgFiles: async () => {
          expiringScans++;
          return ["gamma/file.ts"];
        },
      });
      await expiringFs.find(repo, { query: "gamma" });
      await expiringFs.find(repo, { query: "gamma" });
      ok("find rescans after the index TTL expires", expiringScans === 2, `scans=${expiringScans}`);

      let recoveredScans = 0;
      const flakyFs = new WorkspaceFs({
        findIndexTtlMs: 0,
        rgFiles: async () => {
          recoveredScans++;
          if (recoveredScans === 1) throw new Error("simulated failure");
          return ["delta/kept.ts"];
        },
      });
      const beforeFailure = await flakyFs.find(repo, { query: "delta" });
      const afterFailure = await flakyFs.find(repo, { query: "delta" });
      ok(
        "find keeps working after a failed rescan",
        beforeFailure.length === 0 && afterFailure.some((e) => e.path === "delta/kept.ts"),
        JSON.stringify({ beforeFailure, afterFailure }),
      );

      rmSync(path.join(repo, "deep"), { recursive: true, force: true });
    }

    // =================================================================
    section("Workspace FS: watch / unwatch SSE events");
    // =================================================================
    {
      const watchRes = await http(base, "POST", `/api/experimental/fs/watch?${loc}`, { json: { path: "." } });
      ok("POST watch returns 204", watchRes.status === 204, `${watchRes.status} ${watchRes.text}`);
      ok("watcher registered", server.routes.fs.watcherCount === 1);
      await sleep(180);
      writeFileSync(path.join(repo, "watch-me.txt"), "watch!\n");
      const gotEvent = await waitFor(() =>
        events.some(
          (e) =>
            e.type === "filesystem.changed" &&
            isRecord(e.data) &&
            e.data.file === "watch-me.txt" &&
            (e.data.event === "add" || e.data.event === "change"),
        ),
      );
      ok("filesystem.changed event emitted for new file", gotEvent);
      const fsEvents = events.filter((e) => e.type === "filesystem.changed");
      for (const frame of fsEvents) assertMatchesV2Event(frame);
      ok("filesystem.changed frame validates", fsEvents.length > 0);

      const unwatchRes = await http(base, "DELETE", `/api/experimental/fs/watch?${loc}`, { json: { path: "." } });
      ok("DELETE watch returns 204 and removes watcher", unwatchRes.status === 204 && server.routes.fs.watcherCount === 0);
      unlinkSync(path.join(repo, "watch-me.txt"));
    }

    // =================================================================
    section("Git VCS: info / base / branch / status / diff (working, staged, branch) / init");
    // =================================================================
    {
      const info = await http(base, "GET", `/api/vcs?${loc}`);
      ok("GET /api/vcs returns 200", info.status === 200, `${info.status} ${info.text}`);
      const infoEnv = assertEnvelopeLocationData(info.json, "Vcs.Info");
      const vcsInfo = infoEnv.data as { provider?: string; branch: { current?: string; default?: string } };
      ok("vcs info reports git + main branch", vcsInfo.provider === "git" && vcsInfo.branch.current === "main");

      const baseRes = await http(base, "GET", `/api/vcs/base?${loc}`);
      ok("GET /api/vcs/base returns 200", baseRes.status === 200, `${baseRes.status} ${baseRes.text}`);
      const baseEnv = assertEnvelopeLocationData(baseRes.json, "");
      if (baseEnv.data !== null) assertMatchesSchema("Vcs.Base", baseEnv.data);
      ok("vcs base is main/default", isRecord(baseEnv.data) && baseEnv.data.name === "main" && baseEnv.data.source === "default");

      writeFileSync(path.join(repo, "README.md"), "# Track D repo\n\nhello world\nworking change\n");
      writeFileSync(path.join(repo, "untracked.txt"), "alpha\nbeta\n");

      const statusRes = await http(base, "GET", `/api/vcs/status?${loc}`);
      ok("GET /api/vcs/status returns 200", statusRes.status === 200, `${statusRes.status} ${statusRes.text}`);
      const statusEnv = assertEnvelopeLocationData(statusRes.json, "");
      const statuses = statusEnv.data as Array<{ file: string; additions: number; deletions: number; status: string }>;
      for (const item of statuses) assertMatchesSchema("Vcs.FileStatus", item);
      const readmeStatus = statuses.find((s) => s.file === "README.md");
      const untrackedStatus = statuses.find((s) => s.file === "untracked.txt");
      ok("status reports modified README and added untracked file", readmeStatus?.status === "modified" && (readmeStatus?.additions ?? 0) > 0 && untrackedStatus?.status === "added" && untrackedStatus?.additions === 2);

      const workingDiff = await http(base, "GET", `/api/vcs/diff?${loc}&mode=working&context=2&untracked=true`);
      ok("GET /api/vcs/diff?mode=working returns 200", workingDiff.status === 200, `${workingDiff.status} ${workingDiff.text}`);
      const workingEnv = assertEnvelopeLocationData(workingDiff.json, "");
      const workingDiffs = workingEnv.data as Array<{ file: string; patch: string; additions: number; deletions: number; status: string }>;
      for (const d of workingDiffs) assertMatchesSchema("FileDiff.Info", d);
      const readmeWorking = workingDiffs.find((d) => d.file === "README.md");
      const untrackedDiff = workingDiffs.find((d) => d.file === "untracked.txt");
      ok("working diff has README patch and untracked add", readmeWorking?.status === "modified" && readmeWorking.patch.includes("+working change") && untrackedDiff?.status === "added" && untrackedDiff.patch.includes("+alpha"));

      git(repo, ["add", "README.md"]);
      const stagedDiff = await http(base, "GET", `/api/vcs/diff?${loc}&mode=staged&context=3&untracked=true`);
      ok("GET /api/vcs/diff?mode=staged returns 200", stagedDiff.status === 200, `${stagedDiff.status} ${stagedDiff.text}`);
      const stagedEnv = assertEnvelopeLocationData(stagedDiff.json, "");
      const stagedDiffs = stagedEnv.data as Array<{ file: string; patch: string; additions: number; deletions: number; status: string }>;
      for (const d of stagedDiffs) assertMatchesSchema("FileDiff.Info", d);
      ok("staged diff contains staged README and not untracked", stagedDiffs.some((d) => d.file === "README.md" && d.patch.includes("+working change")) && !stagedDiffs.some((d) => d.file === "untracked.txt"));

      const workingAfterStage = await http(base, "GET", `/api/vcs/diff?${loc}&mode=working&untracked=files`);
      const workingAfterEnv = assertEnvelopeLocationData(workingAfterStage.json, "");
      const workingAfter = workingAfterEnv.data as Array<{ file: string }>;
      ok("working diff excludes staged file, keeps untracked", !workingAfter.some((d) => d.file === "README.md") && workingAfter.some((d) => d.file === "untracked.txt"));

      // reset working tree, then create a feature branch commit for branch diff / base
      git(repo, ["reset", "--hard", "HEAD"]);
      unlinkSync(path.join(repo, "untracked.txt"));
      git(repo, ["checkout", "-b", "feature"]);
      writeFileSync(path.join(repo, "README.md"), "# Track D repo\n\nhello world\nfeature line\n");
      git(repo, ["add", "README.md"]);
      git(repo, ["commit", "-m", "feature change"]);

      const featureInfo = await http(base, "GET", `/api/vcs?${loc}`);
      const featureEnv = assertEnvelopeLocationData(featureInfo.json, "Vcs.Info");
      const featureData = featureEnv.data as { branch: { current?: string; default?: string } };
      ok("vcs info detects feature branch with main default", featureData.branch.current === "feature" && featureData.branch.default === "main");

      const featureBase = await http(base, "GET", `/api/vcs/base?${loc}`);
      const featureBaseEnv = assertEnvelopeLocationData(featureBase.json, "");
      assertMatchesSchema("Vcs.Base", featureBaseEnv.data);
      const baseRef = (featureBaseEnv.data as { ref: string }).ref;

      const branches = await http(base, "GET", `/api/vcs/branch?${loc}&search=feat&limit=10`);
      ok("GET /api/vcs/branch returns 200", branches.status === 200, `${branches.status} ${branches.text}`);
      const branchesEnv = assertEnvelopeLocationData(branches.json, "Vcs.BranchList");
      ok("branch search finds feature", Array.isArray(branchesEnv.data) && (branchesEnv.data as string[]).includes("feature"));

      const branchDiff = await http(base, "GET", `/api/vcs/diff?${loc}&mode=branch&base=${encodeURIComponent(baseRef)}&context=3&untracked=false`);
      ok("GET /api/vcs/diff?mode=branch returns 200", branchDiff.status === 200, `${branchDiff.status} ${branchDiff.text}`);
      const branchEnv = assertEnvelopeLocationData(branchDiff.json, "");
      const branchDiffs = branchEnv.data as Array<{ file: string; patch: string; additions: number; deletions: number; status: string }>;
      for (const d of branchDiffs) assertMatchesSchema("FileDiff.Info", d);
      ok("branch diff includes feature commit change", branchDiffs.some((d) => d.file === "README.md" && d.patch.includes("+feature line")));

      // non-git directory + init
      writeFileSync(path.join(plain, "note.txt"), "plain\n");
      const plainLoc = `location%5Bdirectory%5D=${encodeURIComponent(plain)}`;
      const nonGitInfo = await http(base, "GET", `/api/vcs?${plainLoc}`);
      const nonGitEnv = assertEnvelopeLocationData(nonGitInfo.json, "Vcs.Info");
      ok("non-git /api/vcs returns empty branch", isRecord(nonGitEnv.data) && Object.keys(nonGitEnv.data.branch as object).length === 0);
      const initRes = await http(base, "POST", `/api/vcs/init?${plainLoc}`);
      ok("POST /api/vcs/init returns 204 and initializes repo", initRes.status === 204 && existsSync(path.join(plain, ".git")));
      const initAgain = await http(base, "POST", `/api/vcs/init?${plainLoc}`);
      ok("second init returns 409 conflict", initAgain.status === 409 && isRecord(initAgain.json) && initAgain.json._tag === "ConflictError");
    }

    // =================================================================
    section("Worktrees: create / list / refresh / reject main / remove");
    // =================================================================
    {
      const emptyList = await http(base, "GET", `/api/worktree?projectID=${encodeURIComponent(projectID)}`);
      ok("GET /api/worktree starts empty", emptyList.status === 200 && Array.isArray(emptyList.json) && (emptyList.json as unknown[]).length === 0, `${emptyList.status} ${emptyList.text}`);
      assertMatchesSchema("Worktree.List", emptyList.json);

      const create = await http(base, "POST", "/api/worktree", { json: { projectID, name: "wt-one" } });
      ok("POST /api/worktree returns 200", create.status === 200, `${create.status} ${create.text}`);
      assertMatchesSchema("Worktree.Info", create.json);
      const createdDir = (create.json as { directory: string }).directory;
      ok("worktree directory created with generated branch", existsSync(createdDir) && git(repo, ["branch", "--list", "oc/wt-one"]).includes("oc/wt-one"));

      const listAfter = await http(base, "GET", `/api/worktree?projectID=${encodeURIComponent(projectID)}`);
      assertMatchesSchema("Worktree.List", listAfter.json);
      const listed = listAfter.json as Array<{ directory: string }>;
      ok("list contains created worktree and excludes main", listed.some((w) => w.directory === createdDir) && !listed.some((w) => w.directory === repo));

      const beforeRefreshEvents = events.filter((e) => e.type === "worktree.updated").length;
      const refresh = await http(base, "POST", "/api/worktree/refresh", { json: { projectID } });
      ok("POST /api/worktree/refresh returns 204", refresh.status === 204, `${refresh.status} ${refresh.text}`);
      const updatedEvents = events.filter((e) => e.type === "worktree.updated");
      ok("refresh emits worktree.updated", updatedEvents.length > beforeRefreshEvents);
      for (const ev of updatedEvents) assertMatchesV2Event(ev);

      const deleteMain = await http(base, "DELETE", "/api/worktree", {
        json: { projectID, directory: repo, force: true },
      });
      ok("DELETE main repository worktree is rejected", deleteMain.status === 400 && isRecord(deleteMain.json) && typeof deleteMain.json._tag === "string" && existsSync(repo), `${deleteMain.status} ${deleteMain.text}`);

      const deleteUnrelated = await http(base, "DELETE", "/api/worktree", {
        json: { projectID, directory: outside, force: true },
      });
      ok("DELETE unrelated directory is rejected", deleteUnrelated.status === 400 && existsSync(outside));

      const remove = await http(base, "DELETE", "/api/worktree", {
        json: { projectID, directory: createdDir, force: true },
      });
      ok("DELETE created worktree returns 204", remove.status === 204, `${remove.status} ${remove.text}`);
      ok("worktree directory removed from disk", !existsSync(createdDir));

      const listEnd = await http(base, "GET", `/api/worktree?projectID=${encodeURIComponent(projectID)}`);
      assertMatchesSchema("Worktree.List", listEnd.json);
      ok("worktree list empty after removal", Array.isArray(listEnd.json) && (listEnd.json as unknown[]).length === 0);
    }

    // =================================================================
    section("Context usage (SessionContextUsage.Info)");
    // =================================================================
    {
      const usage = await http(base, "GET", `/api/experimental/session/${sessionID}/context/usage?topItems=5&includeText=false`);
      ok("GET context/usage returns 200", usage.status === 200, `${usage.status} ${usage.text}`);
      const body = usage.json as { data?: unknown };
      ok("context/usage envelope has only data", isRecord(usage.json) && Object.keys(usage.json).sort().join(",") === "data");
      assertMatchesSchema("SessionContextUsage.Info", body.data);
      const data = body.data as {
        sessionID: string;
        throughSeq: number;
        compacted: boolean;
        compactionCount: number;
        estimatedTotal: number;
        window: { measured: number; limit: number };
        cache: { last: { input: number; cacheRead: number; cacheWrite: number } };
        media: { count: number; bytes: number };
        steps: Array<{ messageID: string }>;
      };
      ok("context usage fields mapped from latest call/catalog", data.sessionID === sessionID && data.estimatedTotal === 1390 && data.window.measured === 1250 && data.window.limit === 100_000 && data.cache.last.input === 1000 && data.media.count === 1 && data.media.bytes === 4 && data.steps.length === 1 && data.steps[0]?.messageID === "msg_asst1" && data.compacted === true && data.compactionCount === 1);

      const missingUsage = await http(base, "GET", "/api/experimental/session/ses_missing/context/usage");
      ok("context/usage unknown session returns 404", missingUsage.status === 404 && isRecord(missingUsage.json));

      // Rune addresses the session by the public id it created; the route must
      // resolve it through the alias map and echo the requested id back.
      const aliasUsage = await http(base, "GET", "/api/experimental/session/ses_public_alias/context/usage");
      ok(
        "context/usage resolves a public alias",
        aliasUsage.status === 200 && (aliasUsage.json as { data?: { sessionID?: string } }).data?.sessionID === "ses_public_alias",
        `${aliasUsage.status} ${aliasUsage.text.slice(0, 160)}`,
      );

      // After a compaction the latest assistant is the summary record, whose
      // own token count must keep the context figure from reading 0.
      messages.push({
        info: {
          id: "msg_summary1",
          sessionID,
          role: "assistant",
          summary: true,
          time: { created: 1_700_000_000_600, completed: 1_700_000_000_700 },
          parentID: "msg_user1",
          modelID: "track-d-model",
          providerID: "droid",
          mode: "build",
          path: { cwd: repo, root: repo },
          cost: 0,
          tokens: { input: 258, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          finish: "stop",
        },
        parts: [],
      });
      const afterCompact = await http(base, "GET", `/api/experimental/session/${sessionID}/context/usage`);
      assertMatchesSchema("SessionContextUsage.Info", (afterCompact.json as { data?: unknown }).data);
      const afterData = (afterCompact.json as { data?: { estimatedTotal?: number; compacted?: boolean } }).data;
      ok(
        "context/usage counts the compaction summary instead of 0",
        afterData?.estimatedTotal === 258 && afterData?.compacted === true,
        JSON.stringify(afterData),
      );
    }

    // =================================================================
    section("Factory usage limits (UsageLimits.Info + 60s cache + failure)");
    // =================================================================
    {
      const limitsRes = await http(base, "GET", `/api/experimental/usage/limits?${loc}`);
      ok("GET usage/limits returns 200", limitsRes.status === 200, `${limitsRes.status} ${limitsRes.text}`);
      const env = assertEnvelopeLocationData(limitsRes.json, "UsageLimits.Info");
      const limits = env.data as {
        workspace: { id: string; name?: string; usageURL: string };
        go: { rolling: { percent: number; limited: boolean; resetsAt: number }; weekly: { percent: number; limited: boolean; resetsAt: number }; monthly: { percent: number; limited: boolean; resetsAt: number } };
        budgets: unknown[];
      };
      ok("limits mapped to Factory workspace", limits.workspace.id === "factory" && limits.workspace.usageURL === "https://app.factory.ai/settings/billing");
      ok("rolling/weekly/monthly meters mapped", limits.go.rolling.percent === 40 && limits.go.rolling.limited === false && limits.go.weekly.percent === 100 && limits.go.weekly.limited === true && limits.go.monthly.percent === 55 && limits.go.rolling.resetsAt === Date.parse("2026-12-21T20:00:00.000Z") && Array.isArray(limits.budgets) && limits.budgets.length === 0);
      ok("fetch used Bearer key header without leaking it", lastAuthHeader === "Bearer fk-test-secret-not-logged" && !limitsRes.text.includes("fk-test-secret-not-logged"));
      ok("first request fetched once", fetchCount === 1);

      const cachedRes = await http(base, "GET", `/api/experimental/usage/limits?${loc}`);
      ok("second request within 60s uses cache", cachedRes.status === 200 && fetchCount === 1);
      assertMatchesSchema("UsageLimits.Info", (cachedRes.json as { data?: unknown }).data);

      nowMs += 60_001;
      const refreshed = await http(base, "GET", `/api/experimental/usage/limits?${loc}`);
      ok("request after 60s refreshes", refreshed.status === 200 && fetchCount === 2);
      assertMatchesSchema("UsageLimits.Info", (refreshed.json as { data?: unknown }).data);

      factoryClient.clearCache();
      nowMs += 60_001;
      failFetch = true;
      const failed = await http(base, "GET", `/api/experimental/usage/limits?${loc}`);
      ok("network failure returns standard 503 error", failed.status === 503 && isRecord(failed.json) && failed.json._tag === "ServiceUnavailableError" && typeof failed.json.message === "string", `${failed.status} ${failed.text}`);
      ok("failure body does not leak secret", !failed.text.includes("fk-test-secret"));
      failFetch = false;

      // unconfigured client returns null data (valid schema branch)
      const unconfigured = new FactoryUsageClient({ getApiKey: () => null });
      ok("unconfigured Factory client returns null", (await unconfigured.getLimits()) === null);
    }

    // =================================================================
    section("Factory creators / cleanup hooks");
    // =================================================================
    {
      const bundle = createWorkspaceRouter(server.ctx, { usage: factoryClient });
      ok("createWorkspaceRouter exposes fs/vcs/closeWatchers", bundle.fs instanceof WorkspaceFs && bundle.vcs instanceof WorkspaceVcs && typeof bundle.closeWatchers === "function");
      bundle.closeWatchers();
    }
  } finally {
    if (server !== undefined) await server.close();
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error("Track D test crashed:", err);
  process.exitCode = 1;
});
