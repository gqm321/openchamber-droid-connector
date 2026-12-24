/**
 * Track A bootstrap / metadata routes for the OpenCode 2.6.6 surface.
 *
 * Covers `/api/info`, location, config, project, provider, model, agent,
 * command, skill, mcp, plugin, reference, integration, credential, feature
 * flags and v1 migration status. Every response is built from the strict
 * serializers (`src/v2/serializers.ts`) and matches the OpenAPI component
 * schemas (`additionalProperties: false` everywhere).
 */

import { accessSync, constants, existsSync, statSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { agentDescription, getExposedAgentNames } from "../agent-name.js";
import {
  defaultV2Model,
  flattenModels,
  toV2Agent,
  toV2Provider,
} from "./serializers.js";
import {
  V2_ERROR_TAGS,
  type V2Context,
  type V2SubRouter,
} from "./types.js";

type Json = Record<string, unknown>;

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

function isExecutable(path: string): boolean {
  try {
    if (!existsSync(path)) return false;
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function shellOptions(): Array<{ path: string; name: string; acceptable: boolean }> {
  const candidates: string[] = [];
  const add = (p: string | undefined) => {
    if (typeof p === "string" && p !== "" && !candidates.includes(p)) candidates.push(p);
  };
  if (process.platform === "win32") {
    // ConPTY can spawn any of these; cmd.exe is the one guaranteed to exist.
    add(process.env.ComSpec);
    add(findOnPath("powershell.exe"));
    add(findOnPath("pwsh.exe"));
    const bash = findOnPath("bash.exe");
    // Skip the WSL launcher in System32; a Git/MSYS bash is a real terminal.
    if (bash !== undefined && !/system32/i.test(bash)) add(bash);
  } else {
    add(process.env.SHELL);
    for (const p of ["/bin/zsh", "/usr/bin/zsh", "/bin/bash", "/usr/bin/bash", "/bin/sh", "/usr/bin/sh"]) add(p);
  }
  const out: Array<{ path: string; name: string; acceptable: boolean }> = [];
  for (const p of candidates) {
    const ok = isExecutable(p);
    if (ok) out.push({ path: p, name: basename(p), acceptable: true });
    else if (p === process.env.SHELL) out.push({ path: p, name: basename(p), acceptable: false });
  }
  if (out.length === 0) {
    out.push(
      process.platform === "win32"
        ? { path: process.env.ComSpec ?? "cmd.exe", name: "cmd.exe", acceptable: false }
        : { path: "/bin/sh", name: "sh", acceptable: false },
    );
  }
  return out;
}

/** First `exe` found in PATH (used to discover Windows shells). */
function findOnPath(exe: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const full = join(dir, exe);
    if (isExecutable(full)) return full;
  }
  return undefined;
}

interface ProjectOverride {
  canonical?: string;
  name?: string;
  icon?: { url?: string; override?: string; color?: string };
  commands?: { start?: string };
  updated?: number;
}

interface StoredCredential {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  value: unknown;
}

export function createBootstrapRoutes(ctx: V2Context): V2SubRouter {
  const projectOverrides = new Map<string, ProjectOverride>();
  const projectCreated = new Map<string, number>();
  const credentials = new Map<string, StoredCredential>();

  async function readBody(req: IncomingMessage): Promise<Json | undefined> {
    try {
      const body = await ctx.readJsonBody(req);
      if (body === null || body === undefined) return {};
      return isRecord(body) ? body : undefined;
    } catch {
      return undefined;
    }
  }

  function withLocation(data: unknown, directory: string): { location: { directory: string }; data: unknown } {
    return { location: { directory }, data };
  }

  function agentsList(): ReturnType<typeof toV2Agent>[] {
    return getExposedAgentNames().map((name) =>
      toV2Agent({
        id: name,
        name,
        description: agentDescription(name),
        mode: "primary",
        hidden: false,
        permissions: [],
      }),
    );
  }

  function projectDestinations(directory: string): string[] {
    const dirs = new Set<string>();
    const add = (value: string | undefined) => {
      if (typeof value === "string" && value !== "") dirs.add(resolve(value));
    };
    add(ctx.defaultDirectory);
    add(directory);
    try {
      for (const s of ctx.sessions.listAll()) add(s.directory);
    } catch {
      /* project listing must still work when the session list is unavailable */
    }
    return [...dirs];
  }

  async function sandboxesOf(projectID: string): Promise<string[]> {
    try {
      const wm = ctx.worktrees;
      if (wm === undefined || typeof wm.list !== "function") return [];
      const list = await wm.list(projectID);
      const out: string[] = [];
      for (const item of Array.isArray(list) ? list : []) {
        if (typeof item?.directory === "string" && item.directory !== "" && !out.includes(item.directory)) {
          out.push(item.directory);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async function buildProject(id: string, override: ProjectOverride | undefined): Promise<Json> {
    const now = Date.now();
    const canonical = override?.canonical ?? id;
    let minCreated = Number.POSITIVE_INFINITY;
    let maxUpdated = Number.NEGATIVE_INFINITY;
    try {
      for (const s of ctx.sessions.listAll()) {
        if (resolve(s.directory) !== id && resolve(s.projectID ?? "") !== id) continue;
        if (typeof s.time?.created === "number" && Number.isFinite(s.time.created)) {
          minCreated = Math.min(minCreated, s.time.created);
        }
        if (typeof s.time?.updated === "number" && Number.isFinite(s.time.updated)) {
          maxUpdated = Math.max(maxUpdated, s.time.updated);
        }
      }
    } catch {
      /* ignore unavailable session scan */
    }
    let created = projectCreated.get(id);
    if (created === undefined) {
      created = Number.isFinite(minCreated) ? Math.floor(minCreated) : now;
      projectCreated.set(id, created);
    }
    const updated = Math.max(
      Number.isFinite(maxUpdated) ? Math.floor(maxUpdated) : now,
      override?.updated ?? 0,
    );
    const active = updated;
    const sandboxes = await sandboxesOf(id);
    const out: Json = {
      id,
      canonical,
      time: {
        created: Math.max(0, created),
        updated: Math.max(0, updated),
        active: Math.max(0, active),
      },
      sandboxes,
    };
    if (existsSync(join(canonical, ".git"))) out.vcs = "git";
    if (override?.name !== undefined) out.name = override.name;
    if (override?.icon !== undefined) {
      const icon: Json = {};
      if (override.icon.url !== undefined) icon.url = override.icon.url;
      if (override.icon.override !== undefined) icon.override = override.icon.override;
      if (override.icon.color !== undefined) icon.color = override.icon.color;
      out.icon = icon;
    }
    if (override?.commands !== undefined) {
      const commands: Json = {};
      if (override.commands.start !== undefined) commands.start = override.commands.start;
      out.commands = commands;
    }
    return out;
  }

  async function listProjects(directory: string): Promise<Json[]> {
    const out: Json[] = [];
    for (const id of projectDestinations(directory)) {
      out.push(await buildProject(id, projectOverrides.get(id)));
    }
    return out;
  }

  const sub: V2SubRouter = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
    method: string,
    directory: string,
  ): Promise<boolean> => {
    const M = method.toUpperCase();
    const loc = directory !== "" ? directory : ctx.defaultDirectory;

    if (path === "/api/info" && M === "GET") {
      ctx.sendJson(res, 200, {
        version: ctx.v2Version,
        pid: process.pid,
        hostname: hostname(),
        urls: [ctx.serverUrl],
        paths: { tmp: tmpdir() },
        capabilities: { persistentPty: true },
      });
      return true;
    }

    if (path === "/api/location" && M === "GET") {
      const canonical = resolve(loc);
      ctx.sendJson(res, 200, {
        directory: loc,
        project: { id: canonical, directory: canonical, canonical },
      });
      return true;
    }

    if (path === "/api/location/reload" && M === "POST") {
      ctx.sendEmpty(res, 204);
      return true;
    }

    if (path === "/api/config" && M === "GET") {
      ctx.sendJson(res, 200, []);
      return true;
    }

    if (path === "/api/config/shell" && M === "GET") {
      ctx.sendJson(res, 200, shellOptions());
      return true;
    }

    // --- projects ---
    if (path === "/api/project" && M === "GET") {
      ctx.sendJson(res, 200, await listProjects(loc));
      return true;
    }
    const projectMatch = /^\/api\/project\/([^/]+)$/.exec(path);
    if (projectMatch !== null && M === "PATCH") {
      const projectID = decodeSegment(projectMatch[1] ?? "");
      const body = await readBody(req);
      if (body === undefined) {
        ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "invalid JSON body");
        return true;
      }
      const destinations = projectDestinations(loc);
      const known = destinations.find((id) => id === projectID || resolve(projectID) === id);
      if (known === undefined) {
        ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `project not found: ${projectID}`);
        return true;
      }
      const existing = projectOverrides.get(known) ?? {};
      const next: ProjectOverride = { ...existing, updated: Date.now() };
      if (typeof body.canonical === "string") next.canonical = body.canonical;
      if (typeof body.name === "string") next.name = body.name;
      if (isRecord(body.icon)) {
        const icon: { url?: string; override?: string; color?: string } = {};
        if (typeof body.icon.url === "string") icon.url = body.icon.url;
        if (typeof body.icon.override === "string") icon.override = body.icon.override;
        if (typeof body.icon.color === "string") icon.color = body.icon.color;
        next.icon = icon;
      }
      if (isRecord(body.commands)) {
        const commands: { start?: string } = {};
        if (typeof body.commands.start === "string") commands.start = body.commands.start;
        next.commands = commands;
      }
      projectOverrides.set(known, next);
      ctx.sendJson(res, 200, await buildProject(known, next));
      return true;
    }

    // --- providers ---
    if (path === "/api/provider" && M === "GET") {
      try {
        const cat = await ctx.getCatalog();
        const data = (cat.providers ?? []).map((p) =>
          toV2Provider(p, { activation: "enabled", package: "@factory/droid" }),
        );
        ctx.sendJson(res, 200, withLocation(data, loc));
      } catch (err) {
        ctx.sendError(
          res,
          503,
          "ServiceUnavailableError",
          err instanceof Error ? err.message : "catalog unavailable",
        );
      }
      return true;
    }
    const providerMatch = /^\/api\/provider\/([^/]+)$/.exec(path);
    if (providerMatch !== null && M === "GET") {
      const providerID = decodeSegment(providerMatch[1] ?? "");
      try {
        const cat = await ctx.getCatalog();
        const provider = (cat.providers ?? []).find((p) => p.id === providerID);
        if (provider === undefined) {
          ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `provider not found: ${providerID}`);
          return true;
        }
        ctx.sendJson(
          res,
          200,
          withLocation(toV2Provider(provider, { activation: "enabled", package: "@factory/droid" }), loc),
        );
      } catch (err) {
        ctx.sendError(
          res,
          503,
          "ServiceUnavailableError",
          err instanceof Error ? err.message : "catalog unavailable",
        );
      }
      return true;
    }

    // --- models ---
    if (path === "/api/model" && M === "GET") {
      try {
        const cat = await ctx.getCatalog();
        let data = flattenModels(cat);
        const types = url.searchParams
          .getAll("types")
          .flatMap((v) => v.split(","))
          .map((v) => v.trim())
          .filter((v) => v !== "");
        // The Droid catalog contains chat models only; requesting another type
        // yields an empty (honest) list.
        if (types.length > 0 && !types.includes("chat")) data = [];
        ctx.sendJson(res, 200, withLocation(data, loc));
      } catch (err) {
        ctx.sendError(
          res,
          503,
          "ServiceUnavailableError",
          err instanceof Error ? err.message : "catalog unavailable",
        );
      }
      return true;
    }
    if (path === "/api/model/default" && M === "GET") {
      try {
        const cat = await ctx.getCatalog();
        ctx.sendJson(res, 200, withLocation(defaultV2Model(cat) ?? null, loc));
      } catch (err) {
        ctx.sendError(
          res,
          503,
          "ServiceUnavailableError",
          err instanceof Error ? err.message : "catalog unavailable",
        );
      }
      return true;
    }

    // --- agents ---
    if (path === "/api/agent" && M === "GET") {
      ctx.sendJson(res, 200, withLocation(agentsList(), loc));
      return true;
    }
    const agentMatch = /^\/api\/agent\/([^/]+)$/.exec(path);
    if (agentMatch !== null && M === "GET") {
      const agentID = decodeSegment(agentMatch[1] ?? "");
      const agent = agentsList().find((a) => a.id === agentID);
      if (agent === undefined) {
        ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `agent not found: ${agentID}`);
        return true;
      }
      ctx.sendJson(res, 200, withLocation(agent, loc));
      return true;
    }

    // --- static metadata ---
    if (path === "/api/command" && M === "GET") {
      ctx.sendJson(res, 200, withLocation([], loc));
      return true;
    }
    if (path === "/api/skill" && M === "GET") {
      const skills = ctx.capabilities !== undefined ? await ctx.capabilities.listSkills(loc) : [];
      ctx.sendJson(res, 200, withLocation(skills, loc));
      return true;
    }
    if (path === "/api/mcp" && M === "GET") {
      const servers = ctx.capabilities !== undefined ? await ctx.capabilities.listMcpServers(loc) : [];
      ctx.sendJson(res, 200, withLocation(servers, loc));
      return true;
    }
    if (path === "/api/mcp/resource" && M === "GET") {
      ctx.sendJson(res, 200, withLocation({ resources: [], templates: [] }, loc));
      return true;
    }
    const mcpToggle = /^\/api\/experimental\/mcp\/([^/]+)\/(connect|disconnect)$/.exec(path);
    if (mcpToggle !== null && M === "POST") {
      const server = decodeSegment(mcpToggle[1] ?? "");
      const enabled = mcpToggle[2] === "connect";
      if (ctx.capabilities === undefined) {
        ctx.sendJson(res, 404, { _tag: "McpServerNotFoundError", server, message: `MCP server not found: ${server}` });
        return true;
      }
      try {
        const result = await ctx.capabilities.setMcpServerEnabled(loc, server, enabled);
        if (result === "ok") {
          ctx.sendEmpty(res, 204);
          return true;
        }
        ctx.sendJson(res, 404, { _tag: "McpServerNotFoundError", server, message: `MCP server not found: ${server}` });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.sendError(res, 500, V2_ERROR_TAGS.unknown, msg);
        return true;
      }
    }
    if (path === "/api/plugin" && M === "GET") {
      ctx.sendJson(res, 200, withLocation([], loc));
      return true;
    }
    if (path === "/api/plugin/check" && M === "POST") {
      const body = await readBody(req);
      if (body === undefined) {
        ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "invalid JSON body");
        return true;
      }
      ctx.sendJson(res, 200, withLocation([], loc));
      return true;
    }
    if (path === "/api/plugin/update" && M === "POST") {
      const body = await readBody(req);
      if (body === undefined) {
        ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "invalid JSON body");
        return true;
      }
      ctx.sendEmpty(res, 204);
      return true;
    }
    if (path === "/api/plugin/gui" && M === "GET") {
      ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, "plugin not found");
      return true;
    }
    if (path === "/api/reference" && M === "GET") {
      ctx.sendJson(res, 200, withLocation([], loc));
      return true;
    }
    if (path === "/api/integration" && M === "GET") {
      ctx.sendJson(res, 200, withLocation([], loc));
      return true;
    }
    const integrationMatch = /^\/api\/integration\/([^/]+)$/.exec(path);
    if (integrationMatch !== null && M === "GET") {
      const integrationID = decodeSegment(integrationMatch[1] ?? "");
      ctx.sendError(res, 404, V2_ERROR_TAGS.notFound, `integration not found: ${integrationID}`);
      return true;
    }

    // --- credentials (in-memory; the adapter has no external credential store) ---
    if (path === "/api/credential" && M === "GET") {
      ctx.sendJson(res, 200, { data: [...credentials.values()] });
      return true;
    }
    if (path === "/api/credential" && M === "POST") {
      const body = await readBody(req);
      if (body === undefined) {
        ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "invalid JSON body");
        return true;
      }
      const integrationID = typeof body.integrationID === "string" ? body.integrationID : "";
      if (integrationID === "" || !isRecord(body.value)) {
        ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "integrationID and value are required");
        return true;
      }
      const id =
        typeof body.id === "string" && body.id !== ""
          ? body.id
          : `cred_${Math.random().toString(16).slice(2)}`;
      if (credentials.has(id)) {
        ctx.sendError(res, 409, V2_ERROR_TAGS.unknown, `credential already exists: ${id}`);
        return true;
      }
      const entry: StoredCredential = {
        id,
        integrationID,
        label: typeof body.label === "string" ? body.label : "",
        active: body.activate === true,
        value: body.value,
      };
      credentials.set(id, entry);
      ctx.sendJson(res, 200, { data: entry });
      return true;
    }
    const credentialMatch = /^\/api\/credential\/([^/]+)(\/activate)?$/.exec(path);
    if (credentialMatch !== null) {
      const credentialID = decodeSegment(credentialMatch[1] ?? "");
      const activate = credentialMatch[2] === "/activate";
      if (activate && M === "POST") {
        for (const entry of credentials.values()) entry.active = entry.id === credentialID;
        ctx.sendEmpty(res, 204);
        return true;
      }
      if (M === "PATCH" && !activate) {
        const body = await readBody(req);
        if (body === undefined) {
          ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "invalid JSON body");
          return true;
        }
        const entry = credentials.get(credentialID);
        if (entry !== undefined && typeof body.label === "string") entry.label = body.label;
        ctx.sendEmpty(res, 204);
        return true;
      }
      if (M === "DELETE" && !activate) {
        credentials.delete(credentialID);
        ctx.sendEmpty(res, 204);
        return true;
      }
    }

    if (path === "/api/experimental/flag" && M === "GET") {
      ctx.sendJson(res, 200, withLocation({}, loc));
      return true;
    }
    if (path === "/api/experimental/migration/v1" && M === "GET") {
      ctx.sendJson(res, 200, { status: "completed" });
      return true;
    }

    return false;
  };

  return sub;
}

/** Convenience alias matching the module naming in ARCHITECTURE.md. */
export const createBootstrapRouter = createBootstrapRoutes;
