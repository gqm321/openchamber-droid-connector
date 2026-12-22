#!/usr/bin/env node
/**
 * openchamber-droid-connector CLI.
 *
 * Default mode:
 *   openchamber-droid [--port 4096] [--host 127.0.0.1] [--directory /path]
 *
 * OpenCode-compatible serve mode — OpenChamber spawns
 * `$OPENCODE_BINARY serve --hostname H --port P` and waits for the stdout
 * line "opencode server listening on <url>", then health-checks
 * GET /global/health:
 *   openchamber-droid serve --hostname 127.0.0.1 --port 4096 [--directory /path]
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { configureDaemon } from "./daemon.js";
import { AdapterServer } from "./server.js";

function arg(name: string, fallback: string): string {
  const argv = process.argv;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === `--${name}` && argv[i + 1] !== undefined) return argv[i + 1]!;
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return fallback;
}

/**
 * Load optional KEY=VALUE lines from `~/.config/openchamber-droid-connector/env`
 * (or `OCDROID_ENV_FILE`) without overriding variables already in `process.env`.
 * Makes configuring options like `OCDROID_PRELOAD_TOOLS=mcp:niubash` effortless
 * when OpenChamber Desktop launches the adapter without a login shell.
 */
function loadEnvFile(): void {
  const stateDir = process.env.OCDROID_STATE_DIR ?? join(homedir(), ".config", "openchamber-droid-connector");
  const envFile = process.env.OCDROID_ENV_FILE ?? join(stateDir, "env");
  if (!existsSync(envFile)) return;
  try {
    for (const rawLine of readFileSync(envFile, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key !== "" && (process.env[key] === undefined || process.env[key] === "")) {
        process.env[key] = val;
      }
    }
  } catch {
    /* optional env file */
  }
}

function loadApiKeyAndConfigureSdk(): void {
  const stateDir = process.env.OCDROID_STATE_DIR ?? join(homedir(), ".config", "openchamber-droid-connector");
  const keyFile = process.env.OCDROID_KEY_FILE ?? join(stateDir, "api-key");
  if (!process.env.FACTORY_API_KEY && existsSync(keyFile)) {
    try {
      const key = readFileSync(keyFile, "utf8").trim();
      if (key !== "") process.env.FACTORY_API_KEY = key;
    } catch {
      /* handled by SDK auth error if missing */
    }
  }

  let execPath = process.env.DROID_PATH?.trim();
  if (!execPath && process.platform === "win32") {
    const defaultBin = join(homedir(), "bin", "droid.exe");
    if (existsSync(defaultBin)) execPath = defaultBin;
  }
  if (execPath || process.env.FACTORY_API_KEY) {
    configureDaemon({
      ...(process.env.FACTORY_API_KEY ? { apiKey: process.env.FACTORY_API_KEY } : {}),
      ...(execPath ? { execPath } : {}),
    });
  }
}

// OpenChamber probes `<binary> --version`; the default advertises the opencode
// version the V2.6 adapter implements (Rune Desktop checks compatibility
// against it) and can be overridden via OCDROID_CLI_VERSION if needed.
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  const ver = process.env.OCDROID_CLI_VERSION?.trim() || "2.6.6";
  console.log(`opencode v${ver.replace(/^v/, "")}`);
  process.exit(0);
}

loadEnvFile();
loadApiKeyAndConfigureSdk();

const serveMode = process.argv[2] === "serve";

const port = Number(arg("port", "4096"));
const host = arg("host", arg("hostname", "127.0.0.1"));
const directory = arg("directory", process.cwd());

const server = new AdapterServer({ port, host, defaultDirectory: directory });

await server.start();

if (serveMode) {
  console.log(`opencode server listening on ${server.url}`);
} else {
  console.log(`openchamber-droid-connector listening on ${server.url}`);
  console.log(`default directory: ${directory}`);
}
// Never echo the password itself — only that auth is enforced.
if (process.env.OPENCODE_SERVER_PASSWORD !== undefined && process.env.OPENCODE_SERVER_PASSWORD !== "") {
  console.log("basic auth: enabled (OPENCODE_SERVER_PASSWORD is set)");
} else {
  console.log("basic auth: disabled (set OPENCODE_SERVER_PASSWORD to require it)");
}

const shutdown = (): void => {
  void server.stop().then(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
