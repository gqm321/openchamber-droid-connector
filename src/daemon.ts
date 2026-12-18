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

export function getDaemon(): Promise<ConnectedDroid> {
  if (daemonPromise === undefined) {
    const resolved = resolveDroidConfig();
    daemonPromise = startDaemon(resolved).catch((err) => {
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
