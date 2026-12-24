import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface V2SkillInfo {
  id: string;
  name: string;
  path: string;
  content: string;
  description?: string;
  autoinvoke?: boolean;
}

export type V2McpStatus =
  | { status: "connected" }
  | { status: "pending" }
  | { status: "disabled" }
  | { status: "failed"; error: string }
  | { status: "needs_auth"; error: string };

export interface V2McpServer {
  name: string;
  status: V2McpStatus;
  title?: string;
  integrationID?: string;
}

export interface CapabilitiesDaemonLike {
  skills: {
    list(sessionId: string, options?: { includeContent?: boolean; skillName?: string }): Promise<{
      skills: Array<{
        name: string;
        description?: string | undefined;
        filePath: string;
        enabled?: boolean | undefined;
        userInvocable?: boolean | undefined;
        content?: string | undefined;
      }>;
    }>;
  };
  mcp: {
    getConfig(): Promise<{
      servers: Array<{ name: string; config: { disabled?: boolean | undefined; [k: string]: unknown } }>;
    }>;
    listServers(sessionId: string): Promise<{
      servers: Array<{
        name: string;
        displayName?: string | undefined;
        status: string;
        error?: string | undefined;
        requiresAuth?: boolean | undefined;
      }>;
    }>;
    toggleServer(params: { name: string; enabled: boolean } | Record<string, unknown>): Promise<unknown>;
    updateConfig?: (params: { action: "enable" | "disable"; serverNames: string[] }) => Promise<unknown>;
  };
}

export interface CapabilitiesDeps {
  getDaemon: () => Promise<CapabilitiesDaemonLike>;
  findSessionId: (directory: string) => string | undefined;
  emitEvent?: (directory: string, type: string, data: Record<string, unknown>) => void;
  homeDir?: string; // 默认 os.homedir()，方便测试注入
}

type SkillListItem = {
  name: string;
  description?: string | undefined;
  filePath: string;
  enabled?: boolean | undefined;
  userInvocable?: boolean | undefined;
  content?: string | undefined;
};

type McpListServerItem = {
  name: string;
  displayName?: string | undefined;
  status: string;
  error?: string | undefined;
  requiresAuth?: boolean | undefined;
};

type McpConfigServerItem = { name: string; config: { disabled?: boolean | undefined; [k: string]: unknown } };

function asErrorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object" && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg;
  }
  return "Unknown MCP error";
}

function mapMcpStatus(server: McpListServerItem): V2McpStatus {
  const raw = server.status;
  if (raw === "connected") return { status: "connected" };
  if (raw === "disabled") return { status: "disabled" };
  if (server.requiresAuth === true || raw === "needs_auth" || raw === "unauthenticated") {
    return { status: "needs_auth", error: asErrorMessage(server.error ?? "Authentication required") };
  }
  if (raw === "connecting") return { status: "pending" };
  if (raw === "disconnected") return { status: "disabled" };
  if (raw === "failed") return { status: "failed", error: asErrorMessage(server.error) };
  return { status: "pending" };
}

function toMcpServerFromList(server: McpListServerItem): V2McpServer {
  const out: V2McpServer = {
    name: server.name,
    status: mapMcpStatus(server),
  };
  if (typeof server.displayName === "string" && server.displayName.trim()) {
    out.title = server.displayName;
  }
  return out;
}

function toMcpServerFromConfig(server: McpConfigServerItem): V2McpServer {
  return {
    name: server.name,
    // Rune Desktop disables the toggle switch whenever status is "pending";
    // an enabled server in mcp.json must report "connected" so users can disable it before a session starts.
    status: server.config.disabled === true ? { status: "disabled" } : { status: "connected" },
  };
}

async function existsDir(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isDirectory();
  } catch {
    return false;
  }
}

async function existsFile(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isFile();
  } catch {
    return false;
  }
}

function parseFrontmatter(content: string): { attrs: Record<string, string | boolean>; body: string } {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { attrs: {}, body: content };
  const end = normalized.indexOf("\n---\n", 4);
  if (end < 0) return { attrs: {}, body: content };
  const block = normalized.slice(4, end);
  const body = normalized.slice(end + 5);
  const attrs: Record<string, string | boolean> = {};
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value === "true") attrs[key] = true;
    else if (value === "false") attrs[key] = false;
    else attrs[key] = value;
  }
  return { attrs, body };
}

function toSkillInfoFromDaemon(skill: SkillListItem): V2SkillInfo {
  const out: V2SkillInfo = {
    id: skill.name,
    name: skill.name,
    path: skill.filePath,
    content: typeof skill.content === "string" ? skill.content : "",
  };
  if (typeof skill.description === "string" && skill.description.trim()) {
    out.description = skill.description;
  }
  if (typeof skill.userInvocable === "boolean") {
    out.autoinvoke = skill.userInvocable;
  }
  return out;
}

async function readSkillFile(filePath: string, fallbackName: string): Promise<V2SkillInfo | null> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  const { attrs, body } = parseFrontmatter(content);
  const nameAttr = attrs["name"];
  const descAttr = attrs["description"];
  const userInvocableAttr = attrs["user-invocable"];
  const name = typeof nameAttr === "string" && nameAttr.trim() ? nameAttr.trim() : fallbackName;
  const out: V2SkillInfo = {
    id: name,
    name,
    path: filePath,
    content: body.replace(/^\n+/, ""),
  };
  if (typeof descAttr === "string" && descAttr.trim()) {
    out.description = descAttr.trim();
  }
  if (typeof userInvocableAttr === "boolean") {
    out.autoinvoke = userInvocableAttr;
  }
  return out;
}

async function scanSkillDir(baseDir: string): Promise<V2SkillInfo[]> {
  if (!(await existsDir(baseDir))) return [];
  let entries: string[];
  try {
    entries = await readdir(baseDir);
  } catch {
    return [];
  }
  const out: V2SkillInfo[] = [];
  for (const entry of entries) {
    const skillPath = join(baseDir, entry, "SKILL.md");
    if (!(await existsFile(skillPath))) continue;
    const info = await readSkillFile(skillPath, entry);
    if (info) out.push(info);
  }
  return out;
}

async function readEnabledPlugins(settingsPath: string): Promise<Map<string, boolean> | null> {
  try {
    const raw = await readFile(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const ep = (parsed as { enabledPlugins?: unknown }).enabledPlugins;
    if (!ep || typeof ep !== "object" || Array.isArray(ep)) return null;
    const map = new Map<string, boolean>();
    for (const [k, v] of Object.entries(ep as Record<string, unknown>)) {
      if (typeof v === "boolean") map.set(k, v);
    }
    return map;
  } catch {
    return null;
  }
}

const PLUGIN_INTERNAL_DIRS = new Set([".locks", "cache", "installed_plugins", "known_marketplaces"]);

async function readInstalledPluginManifests(
  pluginsDir: string,
): Promise<Array<{ pluginId: string; installPath: string }>> {
  const manifestsDir = join(pluginsDir, "installed_plugins");
  if (!(await existsDir(manifestsDir))) return [];
  let files: string[];
  try {
    files = await readdir(manifestsDir);
  } catch {
    return [];
  }
  const out: Array<{ pluginId: string; installPath: string }> = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(manifestsDir, file), "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") continue;
      const obj = parsed as { pluginId?: unknown; entry?: { installPath?: unknown } };
      if (typeof obj.pluginId === "string" && typeof obj.entry?.installPath === "string" && obj.entry.installPath.trim()) {
        out.push({ pluginId: obj.pluginId, installPath: obj.entry.installPath });
      }
    } catch {
      /* ignore malformed plugin manifest */
    }
  }
  return out;
}

async function scanPluginSkills(homeDir: string): Promise<V2SkillInfo[]> {
  const pluginsDir = join(homeDir, ".factory", "plugins");
  if (!(await existsDir(pluginsDir))) return [];

  // Merge enabledPlugins from ~/.factory/settings.json and ~/.factory/plugins/settings.json.
  const enabledPlugins = new Map<string, boolean>();
  for (const candidate of [join(homeDir, ".factory", "settings.json"), join(pluginsDir, "settings.json")]) {
    const m = await readEnabledPlugins(candidate);
    if (m) {
      for (const [k, v] of m) enabledPlugins.set(k, v);
    }
  }

  const out: V2SkillInfo[] = [];

  // 1. Factory's actual layout: ~/.factory/plugins/installed_plugins/*.json -> entry.installPath/skills/*/SKILL.md
  const manifests = await readInstalledPluginManifests(pluginsDir);
  for (const manifest of manifests) {
    if (enabledPlugins.get(manifest.pluginId) === false) continue;
    const skills = await scanSkillDir(join(manifest.installPath, "skills"));
    out.push(...skills);
  }

  // 2. Fallback direct layout: ~/.factory/plugins/<pluginName>/skills/*/SKILL.md
  let pluginEntries: string[];
  try {
    pluginEntries = await readdir(pluginsDir);
  } catch {
    return out;
  }
  for (const pluginName of pluginEntries) {
    if (PLUGIN_INTERNAL_DIRS.has(pluginName)) continue;
    const pluginRoot = join(pluginsDir, pluginName);
    if (!(await existsDir(pluginRoot))) continue;
    if (enabledPlugins.get(pluginName) === false) continue;
    const skills = await scanSkillDir(join(pluginRoot, "skills"));
    out.push(...skills);
  }
  return out;
}

export class CapabilitiesService {
  private readonly deps: CapabilitiesDeps;

  constructor(deps: CapabilitiesDeps) {
    this.deps = deps;
  }

  async listMcpServers(directory: string): Promise<V2McpServer[]> {
    try {
      const daemon = await this.deps.getDaemon();
      const sessionId = this.deps.findSessionId(directory);
      if (sessionId) {
        try {
          const res = await daemon.mcp.listServers(sessionId);
          return (res.servers ?? []).map((s) => toMcpServerFromList(s));
        } catch {
          // fall back to getConfig below
        }
      }
      const cfg = await daemon.mcp.getConfig();
      return (cfg.servers ?? []).map((s) => toMcpServerFromConfig(s));
    } catch {
      return [];
    }
  }

  async setMcpServerEnabled(directory: string, serverName: string, enabled: boolean): Promise<"ok" | "not_found"> {
    const daemon = await this.deps.getDaemon();
    const sessionId = this.deps.findSessionId(directory);

    // Confirm existence via listServers/getConfig as requested.
    let exists = false;
    if (sessionId) {
      try {
        const res = await daemon.mcp.listServers(sessionId);
        exists = (res.servers ?? []).some((s) => s.name === serverName);
      } catch {
        // fall back to config check
      }
    }
    if (!exists) {
      try {
        const cfg = await daemon.mcp.getConfig();
        exists = (cfg.servers ?? []).some((s) => s.name === serverName);
      } catch {
        // if config also unavailable, we cannot confirm existence
      }
    }
    if (!exists) return "not_found";

    if (sessionId) {
      try {
        await daemon.mcp.toggleServer({
          serverName,
          enabled,
          settingsLevel: "user",
          sessionId,
        });
      } catch (err) {
        if (typeof daemon.mcp.updateConfig === "function") {
          await daemon.mcp.updateConfig({
            action: enabled ? "enable" : "disable",
            serverNames: [serverName],
          });
        } else {
          throw err;
        }
      }
    } else if (typeof daemon.mcp.updateConfig === "function") {
      await daemon.mcp.updateConfig({
        action: enabled ? "enable" : "disable",
        serverNames: [serverName],
      });
    } else {
      throw new Error("No active Droid session available to toggle MCP server");
    }

    this.deps.emitEvent?.(directory, "mcp.status.changed", { server: serverName });
    return "ok";
  }

  async listSkills(directory: string): Promise<V2SkillInfo[]> {
    const sessionId = this.deps.findSessionId(directory);
    if (sessionId) {
      try {
        const daemon = await this.deps.getDaemon();
        const res = await daemon.skills.list(sessionId, { includeContent: true });
        return (res.skills ?? [])
          .filter((s) => s.enabled !== false)
          .map((s) => toSkillInfoFromDaemon(s));
      } catch {
        // fall through to local scan
      }
    }

    const home = this.deps.homeDir ?? homedir();
    const projectSkills = await scanSkillDir(join(directory, ".factory", "skills"));
    const globalSkills = await scanSkillDir(join(home, ".factory", "skills"));
    const pluginSkills = await scanPluginSkills(home);

    // Priority: project > global > plugin. Deduplicate by name.
    const seen = new Set<string>();
    const out: V2SkillInfo[] = [];
    for (const skill of [...projectSkills, ...globalSkills, ...pluginSkills]) {
      const key = skill.name;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(skill);
    }
    return out;
  }

  notifyDirectoryUpdated(directory: string, serverNames?: string[]): void {
    this.deps.emitEvent?.(directory, "skill.updated", {});
    for (const serverName of serverNames ?? []) {
      this.deps.emitEvent?.(directory, "mcp.status.changed", { server: serverName });
    }
  }
}
