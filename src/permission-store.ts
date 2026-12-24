import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface SavedPermissionRule {
  id: string;
  projectID: string;
  action: string;
  resource: string;
  time: { created: number; updated: number };
}

export const GLOBAL_PROJECT_ID = "global";

function normalizeProjectID(projectID: string): string {
  return projectID === GLOBAL_PROJECT_ID ? GLOBAL_PROJECT_ID : resolve(projectID);
}

function projectKey(projectID: string): string {
  const normalized = normalizeProjectID(projectID);
  if (normalized === GLOBAL_PROJECT_ID) return GLOBAL_PROJECT_ID;
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function cloneRule(rule: SavedPermissionRule): SavedPermissionRule {
  return {
    id: rule.id,
    projectID: rule.projectID,
    action: rule.action,
    resource: rule.resource,
    time: { created: rule.time.created, updated: rule.time.updated },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRule(value: unknown): SavedPermissionRule | undefined {
  if (!isRecord(value)) return undefined;
  const { id, projectID, action, resource, time } = value;
  if (
    typeof id !== "string" ||
    typeof projectID !== "string" ||
    typeof action !== "string" ||
    typeof resource !== "string"
  ) {
    return undefined;
  }
  if (!isRecord(time)) return undefined;
  const { created, updated } = time;
  if (
    typeof created !== "number" ||
    !Number.isFinite(created) ||
    typeof updated !== "number" ||
    !Number.isFinite(updated)
  ) {
    return undefined;
  }
  return {
    id,
    projectID: normalizeProjectID(projectID),
    action,
    resource,
    time: { created: Math.floor(created), updated: Math.floor(updated) },
  };
}

export class PermissionStore {
  private readonly file: string;
  private entries: SavedPermissionRule[] = [];

  constructor(stateDir?: string) {
    const dir =
      stateDir ?? process.env.OCDROID_STATE_DIR ?? join(homedir(), ".config", "openchamber-droid-connector");
    this.file = join(dir, "permissions-saved.json");
    this.load();
  }

  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      if (!Array.isArray(raw)) {
        this.entries = [];
        return;
      }
      const out: SavedPermissionRule[] = [];
      for (const item of raw) {
        const rule = parseRule(item);
        if (rule !== undefined) out.push(rule);
      }
      this.entries = out;
    } catch {
      this.entries = [];
    }
  }

  private persist(): void {
    mkdirSync(join(this.file, ".."), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    const payload = JSON.stringify(this.entries, null, 2);
    writeFileSync(tmp, payload);
    try {
      renameSync(tmp, this.file);
    } catch {
      // Windows may fail to rename over an existing target; fall back to direct write.
      writeFileSync(this.file, payload);
      try {
        unlinkSync(tmp);
      } catch {
        /* best-effort cleanup */
      }
    }
  }

  list(projectID?: string): SavedPermissionRule[] {
    if (projectID === undefined) {
      return this.entries.map((rule) => cloneRule(rule));
    }
    const key = projectKey(projectID);
    return this.entries
      .filter((rule) => projectKey(rule.projectID) === key || rule.projectID === GLOBAL_PROJECT_ID)
      .map((rule) => cloneRule(rule));
  }

  activeForProject(projectID: string): SavedPermissionRule[] {
    return this.list(projectID);
  }

  add(input: { projectID: string; action: string; resource: string }): SavedPermissionRule {
    const projectID = normalizeProjectID(input.projectID);
    const key = projectKey(projectID);
    const existing = this.entries.find(
      (rule) => projectKey(rule.projectID) === key && rule.action === input.action && rule.resource === input.resource,
    );
    if (existing !== undefined) {
      existing.time.updated = Date.now();
      this.persist();
      return cloneRule(existing);
    }

    const now = Date.now();
    const rule: SavedPermissionRule = {
      id: `perm_${randomUUID().replaceAll("-", "")}`,
      projectID,
      action: input.action,
      resource: input.resource,
      time: { created: now, updated: now },
    };
    this.entries.push(rule);
    this.persist();
    return cloneRule(rule);
  }

  update(
    id: string,
    patch: { action?: string | null; resource?: string | null },
  ): SavedPermissionRule | undefined {
    const existing = this.entries.find((rule) => rule.id === id);
    if (existing === undefined) return undefined;

    if (typeof patch.action === "string" && patch.action !== "") {
      existing.action = patch.action;
    }
    if (typeof patch.resource === "string" && patch.resource !== "") {
      existing.resource = patch.resource;
    }
    existing.time.updated = Date.now();
    this.persist();
    return cloneRule(existing);
  }

  delete(id: string): boolean {
    const index = this.entries.findIndex((rule) => rule.id === id);
    if (index < 0) return false;
    this.entries.splice(index, 1);
    this.persist();
    return true;
  }
}
