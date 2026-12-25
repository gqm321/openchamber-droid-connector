/**
 * Shared lazy singleton `ConnectedDroid` daemon (`startDaemon()`).
 *
 * Centralizing daemon access here lets `catalog.ts` (`daemon.models.list`) and
 * `sessions.ts` (`daemon.sessions.*`) share one managed droid daemon process
 * per adapter instance, and allows metadata operations (`archive`, `unarchive`,
 * `rename`, `fork`, `rewind`) on dormant sessions without spawning throwaway
 * session handles.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { configure, startDaemon, type ConnectedDroid, type DroidConfig } from "@factory/droid-sdk/node";

let daemonConfig: DroidConfig = {};
let daemonPromise: Promise<ConnectedDroid> | undefined;

export function resolveDroidConfig(overrides?: DroidConfig): DroidConfig {
  const stateDir = process.env.OCDROID_STATE_DIR ?? join(homedir(), ".config", "openchamber-droid-connector");
  const keyFile = process.env.OCDROID_KEY_FILE ?? join(stateDir, "api-key");

  let apiKey = overrides?.apiKey ?? daemonConfig.apiKey ?? process.env.FACTORY_API_KEY?.trim();
  if (!apiKey && existsSync(keyFile)) {
    try {
      const k = readFileSync(keyFile, "utf8").trim();
      if (k !== "") apiKey = k;
    } catch {
      /* handled by SDK auth error if missing */
    }
  }

  let execPath = overrides?.execPath ?? daemonConfig.execPath ?? process.env.DROID_PATH?.trim();
  if (!execPath && process.platform === "win32") {
    const defaultBin = join(homedir(), "bin", "droid.exe");
    if (existsSync(defaultBin)) execPath = defaultBin;
  }

  return {
    ...daemonConfig,
    ...overrides,
    ...(apiKey ? { apiKey } : {}),
    ...(execPath ? { execPath } : {}),
  };
}

export function configureDaemon(config: DroidConfig): void {
  daemonConfig = { ...daemonConfig, ...config };
  const resolved = resolveDroidConfig();
  if (resolved.apiKey || resolved.execPath) {
    try {
      configure(resolved);
    } catch {
      /* configure() throws if top-level singleton already started; startDaemon uses daemonConfig directly */
    }
  }
}

type InitializeSession = (params: Record<string, unknown>, options?: unknown) => Promise<unknown>;

/**
 * OpenChamber's tool renderers only understand individual calls, and Droid's
 * `Script` wrapper also asks for approval before any PreToolUse hook sees the
 * inner call, so tools run directly unless `script_only` is requested.
 *
 * droid-sdk 0.12 drops `toolExecutionMode` from its public session options, and
 * Droid only reads it when a session is created, so it is added to the request
 * on its way to the daemon.
 */
export function applyToolExecutionMode(daemon: ConnectedDroid): ConnectedDroid {
  const controller = (daemon.sessions as unknown as { controller?: { initializeSession?: InitializeSession } })
    .controller;
  const initialize = controller?.initializeSession;
  if (controller === undefined || typeof initialize !== "function") {
    console.error("[droid] this droid-sdk version cannot set the tool execution mode; tools may run inside Script");
    return daemon;
  }
  const toolExecutionMode = process.env.OCDROID_TOOL_MODE?.trim() === "script_only" ? "script_only" : "direct_only";
  controller.initializeSession = (params, options) =>
    initialize.call(controller, { ...params, toolExecutionMode }, options);
  return daemon;
}

export function getDaemon(): Promise<ConnectedDroid> {
  if (daemonPromise === undefined) {
    const resolved = resolveDroidConfig();
    daemonPromise = startDaemon(resolved)
      .then(applyToolExecutionMode)
      .catch((err) => {
        daemonPromise = undefined;
        throw err;
      });
  }
  return daemonPromise;
}

export async function stopDaemon(): Promise<void> {
  const pending = daemonPromise;
  daemonPromise = undefined;
  if (pending === undefined) return;
  try {
    const daemon = await pending;
    daemon.disconnect();
  } catch {
    /* already failed or disconnected */
  }
}
