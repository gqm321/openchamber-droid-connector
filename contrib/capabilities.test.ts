/**
 * W1-D unit/contract test: CapabilitiesService (Skills + MCP adaptation).
 *
 *   npx tsx contrib/capabilities.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertMatchesSchema } from "./v26-contract-harness.js";
import {
  CapabilitiesService,
  type CapabilitiesDaemonLike,
  type CapabilitiesDeps,
} from "../src/v2/capabilities.js";

let checks = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  checks++;
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
    throw new Error(`Assertion failed: ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeSkill(dir: string, folderName: string, content: string): string {
  const skillDir = join(dir, ".factory", "skills", folderName);
  mkdirSync(skillDir, { recursive: true });
  const file = join(skillDir, "SKILL.md");
  writeFileSync(file, content, "utf8");
  return file;
}

function makeMockDaemon(overrides?: Partial<CapabilitiesDaemonLike>): CapabilitiesDaemonLike {
  const base: CapabilitiesDaemonLike = {
    skills: {
      async list(_sessionId: string, _options?: { includeContent?: boolean; skillName?: string }) {
        return {
          skills: [
            {
              name: "alpha",
              description: "Alpha skill",
              filePath: "C:/tmp/.factory/skills/alpha/SKILL.md",
              enabled: true,
              userInvocable: true,
              content: "# Alpha\nDo alpha things.",
            },
            {
              name: "beta",
              description: "Disabled skill",
              filePath: "C:/tmp/.factory/skills/beta/SKILL.md",
              enabled: false,
              userInvocable: false,
              content: "hidden",
            },
          ],
        };
      },
    },
    mcp: {
      async getConfig() {
        return {
          servers: [
            { name: "local-tool", config: { disabled: false } },
            { name: "disabled-tool", config: { disabled: true } },
          ],
        };
      },
      async listServers(_sessionId: string) {
        return {
          servers: [
            { name: "srv-connected", displayName: "Connected Server", status: "connected" },
            { name: "srv-connecting", displayName: "Connecting Server", status: "connecting" },
            { name: "srv-disabled", status: "disabled" },
            { name: "srv-disconnected", status: "disconnected" },
            { name: "srv-failed", status: "failed", error: "boom" },
            { name: "srv-auth", status: "needs_auth", requiresAuth: true, error: "login required" },
          ],
        };
      },
      async toggleServer(_params: { name: string; enabled: boolean } | Record<string, unknown>) {
        return { ok: true };
      },
    },
  };

  return {
    skills: { ...base.skills, ...(overrides?.skills ?? {}) },
    mcp: { ...base.mcp, ...(overrides?.mcp ?? {}) },
  };
}

async function testListSkillsWithSession(): Promise<void> {
  console.log("\n[listSkills] session-backed");
  const daemon = makeMockDaemon();
  const deps: CapabilitiesDeps = {
    getDaemon: async () => daemon,
    findSessionId: () => "ses_1",
  };
  const svc = new CapabilitiesService(deps);
  const skills = await svc.listSkills("C:/project");

  ok("filters disabled skills", skills.length === 1, `got ${skills.length}`);
  const first = skills[0];
  assert(first);
  ok("maps name/id/path/content", first.id === "alpha" && first.name === "alpha" && first.path.endsWith("alpha/SKILL.md") && first.content.includes("Alpha"));
  ok("maps optional fields", first.description === "Alpha skill" && first.autoinvoke === true);
  assertMatchesSchema("Skill.Info", first);
  ok("Skill.Info schema validates (session)", true);
}

async function testListSkillsColdStart(): Promise<void> {
  console.log("\n[listSkills] cold-start local scan");
  const project = makeTempDir("ocd-cap-proj-");
  const home = makeTempDir("ocd-cap-home-");
  try {
    // Project skill overrides global skill of same name.
    writeSkill(project, "shared", `---
name: shared
description: Project shared
user-invocable: true
---
Project body
`);
    writeSkill(home, "shared", `---
name: shared
description: Global shared
user-invocable: false
---
Global body
`);
    writeSkill(home, "global-only", `---
name: global-only
description: Global only skill
---
Global only body
`);

    // Plugin skill
    const pluginSkillDir = join(home, ".factory", "plugins", "plugA", "skills", "plug-skill");
    mkdirSync(pluginSkillDir, { recursive: true });
    writeFileSync(join(pluginSkillDir, "SKILL.md"), `---
name: plug-skill
description: From plugin
user-invocable: true
---
Plugin body
`, "utf8");

    // Disabled plugin should be skipped
    const disabledPluginSkillDir = join(home, ".factory", "plugins", "plugDisabled", "skills", "hidden-skill");
    mkdirSync(disabledPluginSkillDir, { recursive: true });
    writeFileSync(join(disabledPluginSkillDir, "SKILL.md"), `---
name: hidden-skill
description: should not appear
---
nope
`, "utf8");
    mkdirSync(join(home, ".factory", "plugins"), { recursive: true });
    writeFileSync(join(home, ".factory", "plugins", "settings.json"), JSON.stringify({
      enabledPlugins: { plugA: true, plugDisabled: false },
    }), "utf8");

    const daemon = makeMockDaemon();
    const deps: CapabilitiesDeps = {
      getDaemon: async () => daemon,
      findSessionId: () => undefined, // cold start
      homeDir: home,
    };
    const svc = new CapabilitiesService(deps);
    const skills = await svc.listSkills(project);

    const names = skills.map((s) => s.name);
    ok("contains project+global+plugin skills", names.includes("shared") && names.includes("global-only") && names.includes("plug-skill"), `names=${names.join(",")}`);
    ok("dedupes by name (project overrides global)", names.filter((n) => n === "shared").length === 1, `names=${names.join(",")}`);
    ok("disabled plugin skill excluded", !names.includes("hidden-skill"), `names=${names.join(",")}`);

    const shared = skills.find((s) => s.name === "shared");
    assert(shared);
    ok("project override wins", shared.description === "Project shared" && shared.autoinvoke === true && shared.content.includes("Project body"));
    ok("path points to project file", shared.path.includes(join(project, ".factory", "skills", "shared", "SKILL.md")));

    for (const skill of skills) {
      assertMatchesSchema("Skill.Info", skill);
    }
    ok("all cold-start skills validate against Skill.Info", true);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

async function testListMcpServersWithSession(): Promise<void> {
  console.log("\n[listMcpServers] session-backed status mapping");
  const daemon = makeMockDaemon();
  const deps: CapabilitiesDeps = {
    getDaemon: async () => daemon,
    findSessionId: () => "ses_1",
  };
  const svc = new CapabilitiesService(deps);
  const servers = await svc.listMcpServers("C:/project");

  ok("returns all servers", servers.length === 6, `got ${servers.length}`);
  const byName = new Map(servers.map((s) => [s.name, s]));
  ok("connected mapped", byName.get("srv-connected")?.status.status === "connected");
  ok("connecting mapped to pending", byName.get("srv-connecting")?.status.status === "pending");
  ok("disabled mapped", byName.get("srv-disabled")?.status.status === "disabled");
  ok("disconnected mapped to disabled", byName.get("srv-disconnected")?.status.status === "disabled");
  const failed = byName.get("srv-failed")?.status;
  ok("failed mapped with error", failed?.status === "failed" && failed.error === "boom");
  const needsAuth = byName.get("srv-auth")?.status;
  ok("needs_auth mapped with error", needsAuth?.status === "needs_auth" && needsAuth.error === "login required");
  ok("title included when present", byName.get("srv-connected")?.title === "Connected Server");
  ok("title omitted when absent", !("title" in (byName.get("srv-disabled") ?? {})));

  for (const server of servers) {
    assertMatchesSchema("Mcp.Server", server);
  }
  ok("all session MCP servers validate against Mcp.Server", true);
}

async function testListMcpServersColdStartFallback(): Promise<void> {
  console.log("\n[listMcpServers] cold-start fallback to getConfig");
  const daemon = makeMockDaemon();
  const deps: CapabilitiesDeps = {
    getDaemon: async () => daemon,
    findSessionId: () => undefined,
  };
  const svc = new CapabilitiesService(deps);
  const servers = await svc.listMcpServers("C:/project");

  ok("returns config servers", servers.length === 2, `got ${servers.length}`);
  const byName = new Map(servers.map((s) => [s.name, s]));
  ok("enabled config -> connected (toggleable in Rune UI)", byName.get("local-tool")?.status.status === "connected");
  ok("disabled config -> disabled", byName.get("disabled-tool")?.status.status === "disabled");
  for (const server of servers) {
    assertMatchesSchema("Mcp.Server", server);
  }
  ok("cold-start MCP servers validate", true);
}

async function testListMcpServersFallbackOnListError(): Promise<void> {
  console.log("\n[listMcpServers] fallback when listServers throws");
  const daemon = makeMockDaemon({
    mcp: {
      async getConfig() {
        return { servers: [{ name: "fallback", config: { disabled: false } }] };
      },
      async listServers() {
        throw new Error("session unavailable");
      },
      async toggleServer() {
        return { ok: true };
      },
    },
  });
  const deps: CapabilitiesDeps = {
    getDaemon: async () => daemon,
    findSessionId: () => "ses_1",
  };
  const svc = new CapabilitiesService(deps);
  const servers = await svc.listMcpServers("C:/project");
  ok("falls back to config", servers.length === 1 && servers[0]?.name === "fallback");
  assertMatchesSchema("Mcp.Server", servers[0]);
  ok("fallback server validates", true);
}

async function testListMcpServersDaemonUnavailable(): Promise<void> {
  console.log("\n[listMcpServers] daemon unavailable returns []");
  const deps: CapabilitiesDeps = {
    getDaemon: async () => {
      throw new Error("daemon down");
    },
    findSessionId: () => "ses_1",
  };
  const svc = new CapabilitiesService(deps);
  const servers = await svc.listMcpServers("C:/project");
  ok("returns empty array on daemon error", Array.isArray(servers) && servers.length === 0);
}

async function testSetMcpServerEnabled(): Promise<void> {
  console.log("\n[setMcpServerEnabled] ok / not_found / SSE");
  const calls: Array<Record<string, unknown>> = [];
  const events: Array<{ dir: string; type: string; data: Record<string, unknown> }> = [];
  const daemon = makeMockDaemon({
    mcp: {
      async getConfig() {
        return { servers: [{ name: "srv1", config: { disabled: true } }] };
      },
      async listServers() {
        return { servers: [{ name: "srv1", status: "disabled" }] };
      },
      async toggleServer(params: { name: string; enabled: boolean } | Record<string, unknown>) {
        calls.push(params as Record<string, unknown>);
        return { ok: true };
      },
    },
  });
  const deps: CapabilitiesDeps = {
    getDaemon: async () => daemon,
    findSessionId: () => "ses_123",
    emitEvent: (dir, type, data) => {
      events.push({ dir, type, data });
    },
  };
  const svc = new CapabilitiesService(deps);

  const okResult = await svc.setMcpServerEnabled("C:/project", "srv1", true);
  ok("returns ok when server exists", okResult === "ok");
  ok("toggleServer called once", calls.length === 1, `calls=${calls.length}`);
  const call = calls[0] ?? {};
  ok("passes serverName (not name)", call["serverName"] === "srv1");
  ok("passes enabled", call["enabled"] === true);
  ok("passes settingsLevel=user", call["settingsLevel"] === "user");
  ok("passes sessionId", call["sessionId"] === "ses_123");
  ok("emits mcp.status.changed", events.length === 1 && events[0]?.type === "mcp.status.changed");
  ok("event payload has server name", events[0]?.data["server"] === "srv1");
  ok("event directory preserved", events[0]?.dir === "C:/project");

  const missing = await svc.setMcpServerEnabled("C:/project", "nope", true);
  ok("returns not_found for unknown server", missing === "not_found");
  ok("does not toggle or emit for missing server", calls.length === 1 && events.length === 1);
}

async function testNotifyDirectoryUpdated(): Promise<void> {
  console.log("\n[notifyDirectoryUpdated]");
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const svc = new CapabilitiesService({
    getDaemon: async () => makeMockDaemon(),
    findSessionId: () => undefined,
    emitEvent: (_dir, type, data) => {
      events.push({ type, data });
    },
  });
  svc.notifyDirectoryUpdated("C:/project", ["srvA", "srvB"]);
  ok("emits skill.updated first", events[0]?.type === "skill.updated");
  ok("skill.updated data is empty object", JSON.stringify(events[0]?.data) === "{}");
  ok("emits mcp.status.changed per server", events.length === 3);
  ok("server A event", events[1]?.type === "mcp.status.changed" && events[1]?.data["server"] === "srvA");
  ok("server B event", events[2]?.type === "mcp.status.changed" && events[2]?.data["server"] === "srvB");
}

async function testInstalledPluginsAndAuthAndColdToggle(): Promise<void> {
  console.log("\n[capabilities] installed_plugins manifest + requiresAuth priority + cold-start updateConfig");
  const project = makeTempDir("ocd-cap-proj2-");
  const home = makeTempDir("ocd-cap-home2-");
  try {
    // 1) Factory's real installed_plugins/*.json layout
    const cacheSkillDir = join(home, ".factory", "plugins", "cache", "mkt", "niubash", "v1", "skills", "niubash-shell");
    mkdirSync(cacheSkillDir, { recursive: true });
    writeFileSync(join(cacheSkillDir, "SKILL.md"), `---
name: niubash-shell
description: Niubash shell skill
user-invocable: true
---
Use niu_exec.
`, "utf8");
    const manifestsDir = join(home, ".factory", "plugins", "installed_plugins");
    mkdirSync(manifestsDir, { recursive: true });
    writeFileSync(
      join(manifestsDir, "niubash-user.json"),
      JSON.stringify({
        schemaVersion: 1,
        pluginId: "niubash@mkt",
        entry: { installPath: join(home, ".factory", "plugins", "cache", "mkt", "niubash", "v1") },
      }),
      "utf8",
    );
    writeFileSync(
      join(home, ".factory", "settings.json"),
      JSON.stringify({ enabledPlugins: { "niubash@mkt": true } }),
      "utf8",
    );

    const updateCalls: Array<{ action: "enable" | "disable"; serverNames: string[] }> = [];
    const toggleCalls: Array<Record<string, unknown>> = [];
    const daemon = makeMockDaemon({
      mcp: {
        async getConfig() {
          return { servers: [{ name: "srv-cold", config: { disabled: true } }] };
        },
        async listServers() {
          return {
            servers: [
              { name: "srv-auth-disc", status: "disconnected", requiresAuth: true, error: "token expired" },
              { name: "srv-auth-fail", status: "failed", requiresAuth: true, error: "401" },
            ],
          };
        },
        async toggleServer(params: { name: string; enabled: boolean } | Record<string, unknown>) {
          toggleCalls.push(params as Record<string, unknown>);
          return { ok: true };
        },
        async updateConfig(params: { action: "enable" | "disable"; serverNames: string[] }) {
          updateCalls.push(params);
          return { ok: true };
        },
      },
    });

    // Cold-start plugin skill discovery
    const coldSvc = new CapabilitiesService({
      getDaemon: async () => daemon,
      findSessionId: () => undefined,
      homeDir: home,
    });
    const coldSkills = await coldSvc.listSkills(project);
    ok("discovers installed_plugins manifest skill", coldSkills.some((s) => s.name === "niubash-shell"));

    // Cold-start toggle uses updateConfig instead of toggleServer(missing sessionId)
    const toggleRes = await coldSvc.setMcpServerEnabled(project, "srv-cold", true);
    ok("cold-start toggle returns ok", toggleRes === "ok");
    ok("cold-start toggle calls updateConfig (not toggleServer)", updateCalls.length === 1 && toggleCalls.length === 0);
    ok("cold-start updateConfig args accurate", updateCalls[0]?.action === "enable" && updateCalls[0]?.serverNames[0] === "srv-cold");

    // requiresAuth priority on disconnected/failed
    const liveSvc = new CapabilitiesService({
      getDaemon: async () => daemon,
      findSessionId: () => "ses_live",
      homeDir: home,
    });
    const liveServers = await liveSvc.listMcpServers(project);
    const byName = new Map(liveServers.map((s) => [s.name, s]));
    ok("disconnected + requiresAuth -> needs_auth", byName.get("srv-auth-disc")?.status.status === "needs_auth");
    ok("failed + requiresAuth -> needs_auth", byName.get("srv-auth-fail")?.status.status === "needs_auth");
    for (const s of liveServers) assertMatchesSchema("Mcp.Server", s);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log("W1-D capabilities tests");
  await testListSkillsWithSession();
  await testListSkillsColdStart();
  await testListMcpServersWithSession();
  await testListMcpServersColdStartFallback();
  await testListMcpServersFallbackOnListError();
  await testListMcpServersDaemonUnavailable();
  await testSetMcpServerEnabled();
  await testNotifyDirectoryUpdated();
  await testInstalledPluginsAndAuthAndColdToggle();
  console.log(`\nPassed checks: ${checks}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
