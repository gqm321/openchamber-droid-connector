/**
 * W1-B contract tests for PermissionStore.
 *
 * Covers CRUD, dedupe, persistence across instances, project/global scope merge,
 * corrupt JSON tolerance, and OpenAPI 2.6.6 DTO compliance.
 *
 *   npx tsx contrib/permission-store.test.ts
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertMatchesSchema } from "./v26-contract-harness.js";
import { GLOBAL_PROJECT_ID, PermissionStore } from "../src/permission-store.js";
import type { SavedPermissionRule } from "../src/permission-store.js";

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

function keysOf(rule: SavedPermissionRule): string[] {
  return Object.keys(rule).sort();
}

function timeKeysOf(rule: SavedPermissionRule): string[] {
  return Object.keys(rule.time).sort();
}

function assertRuleShape(name: string, rule: SavedPermissionRule): void {
  ok(`${name} has only 5 top-level keys`, keysOf(rule).join(",") === "action,id,projectID,resource,time");
  ok(`${name} time has only created/updated`, timeKeysOf(rule).join(",") === "created,updated");
  try {
    assertMatchesSchema("PermissionSaved.Info", rule);
    ok(`${name} matches PermissionSaved.Info schema`, true);
  } catch (err) {
    ok(`${name} matches PermissionSaved.Info schema`, false, err instanceof Error ? err.message : String(err));
  }
}

const tmp = mkdtempSync(join(tmpdir(), "oc-perm-store-"));

try {
  section("add + list + DTO shape");
  {
    const store = new PermissionStore(tmp);
    ok("fresh store is empty", store.list().length === 0);

    const a = store.add({ projectID: "D:/Proj/A", action: "read", resource: "file://a.txt" });
    assertRuleShape("added rule", a);
    ok("add returns normalized projectID", a.projectID === resolve("D:/Proj/A"));
    ok("add generates perm_ id", a.id.startsWith("perm_"));
    ok("created/updated are finite numbers", Number.isFinite(a.time.created) && Number.isFinite(a.time.updated));
    ok("created === updated on first add", a.time.created === a.time.updated);

    const listed = store.list();
    ok("list() returns 1 rule", listed.length === 1);
    const listed0 = listed[0];
    if (listed0) assertRuleShape("listed rule", listed0);

    // Returned objects are shallow copies.
    const listedAgain = store.list();
    const l0 = listedAgain[0];
    if (l0) {
      l0.action = "mutated";
      l0.time.created = 0;
    }
    const fresh = store.list()[0];
    ok("list returns shallow copy (top-level)", fresh?.action === "read");
    ok("list returns shallow copy (time)", fresh?.time.created === a.time.created);
  }

  section("dedupe on add");
  {
    const store = new PermissionStore(tmp);
    const before = store.list().find((r) => r.action === "read" && r.resource === "file://a.txt");
    ok("existing rule present before dedupe add", before !== undefined);
    const beforeUpdated = before?.time.updated ?? 0;

    // Ensure time can advance.
    const start = Date.now();
    while (Date.now() === start) {
      // spin briefly for timestamp separation
    }

    const dup = store.add({ projectID: "D:/Proj/A", action: "read", resource: "file://a.txt" });
    ok("dedupe returns same id", dup.id === before?.id);
    ok("dedupe updates time.updated", dup.time.updated >= beforeUpdated);
    ok("dedupe does not create extra entry", store.list().length === 1);
    assertRuleShape("deduped rule", dup);
  }

  section("update");
  {
    const store = new PermissionStore(tmp);
    const current = store.list()[0];
    ok("has rule to update", current !== undefined);
    if (!current) throw new Error("missing rule");

    const start = Date.now();
    while (Date.now() === start) {
      // spin briefly
    }

    const updated = store.update(current.id, { action: "write", resource: "file://b.txt" });
    ok("update returns rule", updated !== undefined);
    if (updated) {
      ok("update changed action", updated.action === "write");
      ok("update changed resource", updated.resource === "file://b.txt");
      ok("update refreshed time.updated", updated.time.updated >= current.time.updated);
      ok("update preserved created", updated.time.created === current.time.created);
      assertRuleShape("updated rule", updated);
    }

    // Non-string / empty string patches should not change fields.
    const after = store.update(current.id, { action: "", resource: null });
    ok("empty/null patch returns rule", after !== undefined);
    if (after) {
      ok("empty action not applied", after.action === "write");
      ok("null resource not applied", after.resource === "file://b.txt");
      assertRuleShape("after no-op patch", after);
    }

    const missing = store.update("perm_missing", { action: "x" });
    ok("update missing returns undefined", missing === undefined);
  }

  section("delete");
  {
    const store = new PermissionStore(tmp);
    const current = store.list()[0];
    ok("has rule to delete", current !== undefined);
    if (!current) throw new Error("missing rule");

    ok("delete existing returns true", store.delete(current.id) === true);
    ok("list empty after delete", store.list().length === 0);
    ok("delete missing returns false", store.delete(current.id) === false);
  }

  section("persistence across instances");
  {
    const dir = mkdtempSync(join(tmpdir(), "oc-perm-persist-"));
    try {
      const store1 = new PermissionStore(dir);
      const g = store1.add({ projectID: GLOBAL_PROJECT_ID, action: "exec", resource: "cmd://*" });
      const p = store1.add({ projectID: "D:/Proj/Persist", action: "edit", resource: "file://*" });
      assertRuleShape("persisted global", g);
      assertRuleShape("persisted project", p);

      const store2 = new PermissionStore(dir);
      const all = store2.list();
      ok("reloaded store sees 2 rules", all.length === 2);
      const ids = all.map((r) => r.id).sort();
      ok("reloaded ids match", ids[0] === [g.id, p.id].sort()[0] && ids[1] === [g.id, p.id].sort()[1]);
      const reloadedGlobal = all.find((r) => r.id === g.id);
      const reloadedProject = all.find((r) => r.id === p.id);
      if (reloadedGlobal) assertRuleShape("reloaded global", reloadedGlobal);
      if (reloadedProject) assertRuleShape("reloaded project", reloadedProject);
      ok("reloaded global projectID is global", reloadedGlobal?.projectID === GLOBAL_PROJECT_ID);
      ok("reloaded project projectID normalized", reloadedProject?.projectID === resolve("D:/Proj/Persist"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  section("project scope + global merge");
  {
    const dir = mkdtempSync(join(tmpdir(), "oc-perm-scope-"));
    try {
      const store = new PermissionStore(dir);
      const globalRule = store.add({ projectID: GLOBAL_PROJECT_ID, action: "read", resource: "*" });
      const projA = store.add({ projectID: "D:/Scope/A", action: "write", resource: "A/*" });
      const projB = store.add({ projectID: "D:/Scope/B", action: "write", resource: "B/*" });

      const listA = store.list("D:/Scope/A");
      ok("list(A) includes project A + global", listA.length === 2);
      ok("list(A) contains global", listA.some((r) => r.id === globalRule.id));
      ok("list(A) contains A", listA.some((r) => r.id === projA.id));
      ok("list(A) excludes B", !listA.some((r) => r.id === projB.id));

      const listB = store.list("D:/Scope/B");
      ok("list(B) includes project B + global", listB.length === 2);
      ok("list(B) contains global", listB.some((r) => r.id === globalRule.id));
      ok("list(B) contains B", listB.some((r) => r.id === projB.id));

      const activeA = store.activeForProject("D:/Scope/A");
      ok("activeForProject(A) equals scoped list", activeA.map((r) => r.id).sort().join(",") === listA.map((r) => r.id).sort().join(","));

      const all = store.list();
      ok("list() without arg returns all 3", all.length === 3);

      for (const rule of [...listA, ...listB, ...all]) assertRuleShape("scoped rule", rule);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  section("corrupt / missing JSON tolerance");
  {
    const dir = mkdtempSync(join(tmpdir(), "oc-perm-corrupt-"));
    try {
      const file = join(dir, "permissions-saved.json");
      writeFileSync(file, "{ this is not json", "utf8");
      const store1 = new PermissionStore(dir);
      ok("corrupt JSON falls back to empty list", store1.list().length === 0);

      // Store should still be usable after corrupt load.
      const added = store1.add({ projectID: GLOBAL_PROJECT_ID, action: "read", resource: "*" });
      ok("store usable after corrupt load", store1.list().length === 1);
      assertRuleShape("rule after corrupt recovery", added);

      // Non-array JSON.
      writeFileSync(file, JSON.stringify({ foo: "bar" }), "utf8");
      const store2 = new PermissionStore(dir);
      ok("non-array JSON falls back to empty list", store2.list().length === 0);

      // Array with junk entries is filtered.
      writeFileSync(
        file,
        JSON.stringify([
          null,
          42,
          { id: "x" },
          {
            id: "perm_good",
            projectID: GLOBAL_PROJECT_ID,
            action: "read",
            resource: "ok",
            time: { created: 1, updated: 2 },
          },
          {
            id: "perm_badtime",
            projectID: GLOBAL_PROJECT_ID,
            action: "read",
            resource: "ok",
            time: { created: "nope", updated: 2 },
          },
        ]),
        "utf8",
      );
      const store3 = new PermissionStore(dir);
      const recovered = store3.list();
      ok("junk entries filtered, valid kept", recovered.length === 1);
      ok("valid entry preserved", recovered[0]?.id === "perm_good");
      if (recovered[0]) assertRuleShape("recovered rule", recovered[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  if (process.platform === "win32") {
    section("Windows case-insensitive projectID matching");
    const dir = mkdtempSync(join(tmpdir(), "oc-perm-wincase-"));
    try {
      const store = new PermissionStore(dir);
      const added = store.add({ projectID: "D:/Workspaces/MyRepo", action: "bash", resource: "git status *" });
      const dedup = store.add({ projectID: "d:\\workspaces\\myrepo", action: "bash", resource: "git status *" });
      ok("same path different drive/case dedupes", dedup.id === added.id);
      const listed = store.list("d:/workspaces/MYREPO");
      ok("list matches regardless of drive/path case", listed.length === 1 && listed[0]?.id === added.id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  section("delete persistence");
  {
    const dir = mkdtempSync(join(tmpdir(), "oc-perm-delpersist-"));
    try {
      const store1 = new PermissionStore(dir);
      const a = store1.add({ projectID: GLOBAL_PROJECT_ID, action: "a", resource: "1" });
      store1.add({ projectID: GLOBAL_PROJECT_ID, action: "b", resource: "2" });
      ok("delete returns true", store1.delete(a.id) === true);

      const store2 = new PermissionStore(dir);
      const remaining = store2.list();
      ok("delete persisted across instances", remaining.length === 1);
      ok("correct rule remained", remaining[0]?.action === "b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) process.exit(1);
