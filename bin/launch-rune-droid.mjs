#!/usr/bin/env node
/**
 * Cross-platform launcher: OpenCode Desktop (Rune) + this Droid adapter.
 *
 * Starts `opencode-droid serve` (or reuses a compatible adapter already
 * listening on the same address), waits for /api/info, then launches the
 * desktop client pointed at it:
 *
 *   OPENCODE_NO_LOCAL_SERVER=1
 *   OPENCODE_SERVER_URL=http://<host>:<port>
 *   OPENCODE_SERVER_PASSWORD=<per-profile password>
 *   RUNE_DIRS_ROOT=<profile>/rune        (isolated Rune profile)
 *
 * The adapter this launcher started is stopped when the client exits. The
 * Basic Auth password is generated once per profile and kept in
 * <profile>/.server-password, so a restarted adapter still accepts the
 * client's reconnects. Nothing secret is printed.
 *
 * This is the portable counterpart of bin/launch-opencode-rune-droid.sh
 * (which stays Linux/AppRun only). Enter through bin/launch-rune-droid.cmd on
 * Windows or bin/launch-rune-droid.sh elsewhere; both forward to this file.
 *
 * Environment (same names as the bash launcher):
 *   OCDROID_HOST          Adapter listen host (default: 127.0.0.1)
 *   OCDROID_PORT          Adapter listen port (default: 4096)
 *   OCDROID_DIRECTORY     Workspace exposed to Rune (default: current directory)
 *   RUNE_APP              Rune executable (default: discovered per platform)
 *   RUNE_PROFILE_ROOT     Isolated Rune profile root (Rune's own dirs: <root>/rune)
 *   OCDROID_ADAPTER_LOG   Adapter log path (default: <profile>/adapter.log)
 *   OCDROID_ALLOW_RUNNING_RUNE=1
 *                         Launch even when an OpenCode Desktop instance is
 *                         already running (a second launch normally only
 *                         focuses the first one and ignores these settings)
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const IS_LINUX = process.platform === "linux";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");

const HOST = process.env.OCDROID_HOST ?? "127.0.0.1";
const PORT = Number(process.env.OCDROID_PORT ?? "4096");
const WORKSPACE = path.resolve(process.env.OCDROID_DIRECTORY ?? process.cwd());
const PROFILE_ROOT = path.resolve(
  process.env.RUNE_PROFILE_ROOT ??
    path.join(process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"), "opencode-rune-droid"),
);
const RUNE_DIRS = path.join(PROFILE_ROOT, "rune");
const ADAPTER_LOG = process.env.OCDROID_ADAPTER_LOG ?? path.join(PROFILE_ROOT, "adapter.log");
const PASSWORD_FILE = path.join(PROFILE_ROOT, ".server-password");
const SERVER_URL = `http://${HOST}:${PORT}`;

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  printHelp();
  process.exit(0);
}
const runeArgs = argv;

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);

function printHelp() {
  console.log(`Usage: node bin/launch-rune-droid.mjs [Rune arguments...]

Starts the Droid adapter, waits for it, launches OpenCode Desktop (Rune)
against it and stops the adapter when the desktop exits.

Environment overrides:
  OCDROID_HOST          Adapter listen host (default: 127.0.0.1)
  OCDROID_PORT          Adapter listen port (default: 4096)
  OCDROID_DIRECTORY     Workspace exposed to Rune (default: current directory)
  RUNE_APP              Rune executable (default: discovered per platform)
  RUNE_PROFILE_ROOT     Isolated Rune profile root (Rune's own dirs: <root>/rune)
  OCDROID_ADAPTER_LOG   Adapter log path (default: <profile>/adapter.log)
  OCDROID_ALLOW_RUNNING_RUNE=1
                        Launch even when an OpenCode Desktop instance is running

Windows defaults: the executable registered for the opencode:// URL scheme,
then %LOCALAPPDATA%\\Programs\\ai.opencode.desktop\\opencode-desktop.exe.
macOS default: the first /Applications/*opencode*.app binary.
Linux default: squashfs-root/AppRun in this repository.

The Basic Auth password is generated once per profile and stored as
<profile>/.server-password.`);
}

async function main() {
  const runeApp = resolveRuneApp();
  if (runeApp === undefined || !existsSync(runeApp)) {
    console.error(`Rune executable not found: ${runeApp ?? "(none discovered)"}`);
    console.error("Set RUNE_APP to the OpenCode Desktop executable for your platform.");
    return 1;
  }

  mkdirSync(RUNE_DIRS, { recursive: true });
  mkdirSync(path.dirname(ADAPTER_LOG), { recursive: true });

  const password = ensurePassword();

  const running = runningRunePids(runeApp);
  if (running.length > 0 && process.env.OCDROID_ALLOW_RUNNING_RUNE !== "1") {
    console.error(`OpenCode Desktop is already running (pid: ${running.join(" ")}).`);
    console.error("Close it first: a second launch only focuses the first window and ignores the new server URL/password.");
    console.error("(Set OCDROID_ALLOW_RUNNING_RUNE=1 to launch anyway.)");
    return 1;
  }

  let adapterChild = null;
  if (await portInUse()) {
    if (await adapterAnswers(password)) {
      console.log(`Reusing the adapter already listening at ${SERVER_URL}`);
    } else {
      console.error(`Port ${PORT} on ${HOST} is already in use by another process (not this adapter).`);
      console.error("Stop it, or pick another port with OCDROID_PORT=...");
      return 1;
    }
  } else {
    adapterChild = startAdapter(runeApp, password);
    const ready = await waitForAdapter(adapterChild, password);
    if (!ready) {
      console.error(`Adapter did not become ready at ${SERVER_URL}; last log lines:`);
      tailLog(ADAPTER_LOG, 50);
      stopAdapterSync(adapterChild);
      return 1;
    }
  }

  console.log(`Adapter ready at ${SERVER_URL} (workspace: ${WORKSPACE})`);
  console.log(`Adapter log: ${ADAPTER_LOG}`);
  console.log(`Rune profile: ${PROFILE_ROOT} (Rune dirs: ${RUNE_DIRS})`);

  let cleaning = false;
  const cleanup = () => {
    if (cleaning || adapterChild === null) return;
    cleaning = true;
    stopAdapterSync(adapterChild);
  };
  process.once("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  const code = await runRune(runeApp, password);

  if (adapterChild !== null) await stopAdapter(adapterChild);
  return code;
}

// ---------------------------------------------------------------------
// Rune discovery
// ---------------------------------------------------------------------

function resolveRuneApp() {
  const explicit = process.env.RUNE_APP?.trim();
  if (explicit !== undefined && explicit !== "") return path.resolve(explicit);
  if (IS_WIN) return windowsRuneFromRegistry() ?? windowsRuneDefault();
  if (IS_MAC) return macRuneDefault();
  return path.join(ROOT_DIR, "squashfs-root", "AppRun");
}

/** The opencode:// URL handler registered by the Windows installer. */
function windowsRuneFromRegistry() {
  for (const hive of ["HKCU", "HKLM"]) {
    const key = `${hive}\\Software\\Classes\\opencode\\shell\\open\\command`;
    const result = spawnSync("reg", ["query", key, "/ve"], { encoding: "utf8", windowsHide: true });
    if (result.status !== 0) continue;
    const match = /"([^"]+\.exe)"/i.exec(result.stdout) ?? /(\S+\.exe)/i.exec(result.stdout);
    if (match !== null && existsSync(match[1])) return match[1];
  }
  return undefined;
}

function windowsRuneDefault() {
  const local = process.env.LOCALAPPDATA;
  if (local === undefined) return undefined;
  const candidate = path.join(local, "Programs", "ai.opencode.desktop", "opencode-desktop.exe");
  return existsSync(candidate) ? candidate : undefined;
}

function macRuneDefault() {
  try {
    for (const name of readdirSync("/Applications")) {
      if (!name.endsWith(".app") || !/opencode/i.test(name)) continue;
      const macosDir = path.join("/Applications", name, "Contents", "MacOS");
      if (!existsSync(macosDir)) continue;
      for (const entry of readdirSync(macosDir)) {
        const full = path.join(macosDir, entry);
        if (statSync(full).isFile()) return full;
      }
    }
  } catch {
    // /Applications unreadable: fall through
  }
  return undefined;
}

/** Version file shipped next to the desktop executable (Windows install). */
function desktopVersionOf(runeApp) {
  try {
    const raw = readFileSync(path.join(path.dirname(runeApp), "opencode-cli.version"), "utf8").trim();
    return /^\d+\.\d+\.\d+/.test(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------

/**
 * Same choice as bin/opencode-droid: the compiled dist/cli.js when it is
 * newer than every source file, otherwise tsx on the sources.
 */
function resolveAdapterCommand() {
  const dist = path.join(ROOT_DIR, "dist", "cli.js");
  const srcEntry = path.join(ROOT_DIR, "src", "cli.ts");
  const tsxCli = path.join(ROOT_DIR, "node_modules", "tsx", "dist", "cli.mjs");
  const distExists = existsSync(dist);
  if (distExists && newestSourceMtime(path.join(ROOT_DIR, "src")) <= statSync(dist).mtimeMs) {
    return { cmd: process.execPath, args: [dist] };
  }
  if (existsSync(tsxCli)) return { cmd: process.execPath, args: [tsxCli, srcEntry] };
  if (distExists) return { cmd: process.execPath, args: [dist] };
  throw new Error(`adapter is not built (no dist/cli.js and no tsx): run npm install in ${ROOT_DIR}`);
}

function newestSourceMtime(dir) {
  let newest = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name.endsWith(".ts")) {
        try {
          newest = Math.max(newest, statSync(full).mtimeMs);
        } catch {
          // vanished mid-scan
        }
      }
    }
  }
  return newest;
}

function startAdapter(runeApp, password) {
  const adapter = resolveAdapterCommand();
  const env = {
    ...process.env,
    OPENCODE_SERVER_PASSWORD: password,
    OCDROID_DEBUG_LOG: process.env.OCDROID_DEBUG_LOG ?? path.join(PROFILE_ROOT, "http.log"),
  };
  // Advertise the desktop's own version so its compatibility check passes.
  const version = desktopVersionOf(runeApp);
  if (version !== undefined) {
    if (process.env.OCDROID_V2_VERSION === undefined) env.OCDROID_V2_VERSION = version;
    if (process.env.OCDROID_CLI_VERSION === undefined) env.OCDROID_CLI_VERSION = version;
  }
  const logFd = openSync(ADAPTER_LOG, "a");
  try {
    return spawn(
      adapter.cmd,
      [...adapter.args, "serve", "--hostname", HOST, "--port", String(PORT), "--directory", WORKSPACE],
      { env, stdio: ["ignore", logFd, logFd], windowsHide: true },
    );
  } finally {
    closeSync(logFd);
  }
}

async function waitForAdapter(child, password) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (child.exitCode !== null) return false;
    if (await adapterAnswers(password)) return true;
    await delay(100);
  }
  return false;
}

/** Graceful stop: SIGTERM on POSIX, process-tree kill on Windows. */
async function stopAdapter(child) {
  if (child.exitCode !== null) return;
  if (IS_WIN) {
    stopAdapterSync(child);
    return;
  }
  child.kill("SIGTERM");
  await Promise.race([onceExit(child), delay(2000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

/** Best-effort synchronous stop, usable from signal handlers. */
function stopAdapterSync(child) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (IS_WIN) {
    // child.kill() only terminates the adapter itself; /T also reaps droid
    // and PTY children.
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
}

function onceExit(child) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => child.once("exit", (code) => resolve(code ?? 1)));
}

// ---------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------

async function runRune(runeApp, password) {
  const env = {
    ...process.env,
    OPENCODE_NO_LOCAL_SERVER: "1",
    OPENCODE_SERVER_URL: SERVER_URL,
    OPENCODE_SERVER_PASSWORD: password,
    RUNE_DIRS_ROOT: RUNE_DIRS,
  };
  const child = spawn(runeApp, runeArgs, { env, stdio: "inherit" });
  const code = await onceExit(child);
  // Self-update / relaunch handoff: the stub may exit while a new instance
  // keeps running. Keep the adapter alive until no instance is left.
  if (runningRunePids(runeApp).length > 0) {
    while (runningRunePids(runeApp).length > 0) await delay(1000);
  }
  return code;
}

/** PIDs of running desktop instances (profile-matched on Linux, any on Windows/macOS). */
function runningRunePids(runeApp) {
  if (IS_LINUX) return linuxRunePids(runeApp);
  if (IS_WIN) return windowsRunePids(path.basename(runeApp));
  if (IS_MAC) return macRunePids(runeApp);
  return [];
}

function linuxRunePids(runeApp) {
  let exeTarget;
  try {
    exeTarget = realpathSync(runeApp);
  } catch {
    return [];
  }
  const pids = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try {
      if (realpathSync(`/proc/${entry}/exe`) !== exeTarget) continue;
      const environ = readFileSync(`/proc/${entry}/environ`, "utf8").split("\0");
      if (
        environ.includes(`RUNE_DIRS_ROOT=${RUNE_DIRS}`) ||
        environ.includes(`XDG_DATA_HOME=${path.join(PROFILE_ROOT, "data")}`)
      ) {
        pids.push(pid);
      }
    } catch {
      // process vanished
    }
  }
  return pids;
}

function windowsRunePids(imageName) {
  const result = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${imageName}`, "/FO", "CSV", "/NH"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) return [];
  const pids = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^"([^"]+)","(\d+)"/.exec(line);
    if (match !== null && match[1].toLowerCase() === imageName.toLowerCase()) pids.push(Number(match[2]));
  }
  return pids;
}

function macRunePids(runeApp) {
  const result = spawnSync("pgrep", ["-f", runeApp], { encoding: "utf8" });
  if (result.status !== 0) return [];
  return result.stdout
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
}

// ---------------------------------------------------------------------
// Adapter password / HTTP probing
// ---------------------------------------------------------------------

function ensurePassword() {
  try {
    const existing = readFileSync(PASSWORD_FILE, "utf8").trim();
    if (existing !== "") return existing;
  } catch {
    // no file yet
  }
  const password = randomBytes(24).toString("hex");
  // On Windows `mode` is ignored; the file inherits the per-user ACL of the
  // profile directory, which already excludes other users.
  writeFileSync(PASSWORD_FILE, password, { mode: 0o600 });
  return password;
}

function portInUse() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port: PORT });
    const done = (inUse) => {
      socket.destroy();
      resolve(inUse);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(1000, () => done(false));
  });
}

/** True only when the listener speaks the adapter's /api/info with this password. */
function adapterAnswers(password) {
  return new Promise((resolve) => {
    const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const req = http.get(`${SERVER_URL}/api/info`, { headers: { authorization: auth }, timeout: 2000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve(res.statusCode === 200 && body.includes('"capabilities"')));
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

function tailLog(file, lines) {
  try {
    const all = readFileSync(file, "utf8").split(/\r?\n/);
    console.error(all.slice(Math.max(0, all.length - lines)).join("\n"));
  } catch {
    // no log yet
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}
