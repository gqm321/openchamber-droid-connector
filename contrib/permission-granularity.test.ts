/**
 * W2-C: SessionManager niubash permission granularity tests.
 *
 *   npx tsx contrib/permission-granularity.test.ts
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolConfirmationOutcome } from "@factory/droid-sdk/node";
import { PermissionStore } from "../src/permission-store.js";
import { extractNiubashCommands, SessionManager } from "../src/sessions.js";
import type { OCEvent, OCPermissionRequest } from "../src/types.js";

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

function deepEq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(name, a === e, a === e ? "" : `expected ${e}, got ${a}`);
}

type PendingPermissionLike = {
  request: OCPermissionRequest;
  options: Array<{ label: string; value: string }>;
  resolve: (outcome: string) => void;
  managedShellAlways: boolean;
  projectID: string;
  saveAction: string;
  savePatterns: string[];
};

type ManagedSessionLike = {
  info: { id: string; directory: string };
  turn?: { message: { id: string }; tools: Map<string, { callID: string }> };
  pending: Map<string, PendingPermissionLike>;
};

type SessionManagerInternals = {
  sessions: Map<string, ManagedSessionLike>;
  onPermission: (s: ManagedSessionLike | undefined, params: unknown) => Promise<string>;
  configure: (droid: { updateSettings: (s: Record<string, unknown>) => Promise<void> }) => Promise<void>;
};

function makeManager() {
  const events: Array<{ directory: string; event: OCEvent }> = [];
  const sm = new SessionManager((directory, event) => {
    events.push({ directory, event });
  });
  const internals = sm as unknown as SessionManagerInternals;
  const dir = "C:/tmp/project-a";
  const session: ManagedSessionLike = {
    info: { id: "ses_test_1", directory: dir },
    turn: { message: { id: "msg_test_1" }, tools: new Map() },
    pending: new Map(),
  };
  internals.sessions.set(session.info.id, session);
  return { sm, internals, events, session, dir };
}

function askedEvents(events: Array<{ directory: string; event: OCEvent }>): OCPermissionRequest[] {
  const out: OCPermissionRequest[] = [];
  for (const e of events) {
    if (e.event.type === "permission.asked") out.push(e.event.properties);
  }
  return out;
}

async function main(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), "ocdroid-perm-"));
  const store = new PermissionStore(temp);
  try {
    console.log("== W2-C: SessionManager permission granularity ==");

    // 1) direct niubash___niu_exec asks with real command + always, "always" saves rule and resolves proceed_once
    {
      const { sm, internals, events, session } = makeManager();
      sm.setPermissionStore(store);

      const p = internals.onPermission(session, {
        toolUses: [
          {
            confirmationType: "mcp_tool",
            toolUse: { id: "toolu_1", name: "niubash___niu_exec", input: { command: "git status --short" } },
          },
        ],
        options: [
          { label: "Proceed once", value: ToolConfirmationOutcome.ProceedOnce },
          { label: "Always this tool", value: ToolConfirmationOutcome.ProceedAlwaysTools },
          { label: "Cancel", value: ToolConfirmationOutcome.Cancel },
        ],
      });

      const asked = askedEvents(events);
      ok("1: one permission asked", asked.length === 1, `got ${asked.length}`);
      const req = asked[0];
      ok("1: permission is bash", req?.permission === "bash", `got ${String(req?.permission)}`);
      deepEq("1: patterns contain real command", req?.patterns, ["git status --short"]);
      deepEq("1: always suggests git status *", req?.always, ["git status *"]);

      const requestId = req?.id ?? "";
      const replied = sm.replyPermission(requestId, "always");
      ok("1: reply accepted", replied === true);
      const outcome = await p;
      ok("1: resolves proceed_once", outcome === ToolConfirmationOutcome.ProceedOnce, `got ${String(outcome)}`);

      const rules = store.activeForProject(session.info.directory);
      ok("1: rule saved", rules.length === 1, `got ${rules.length}`);
      ok("1: saved action is bash", rules[0]?.action === "bash", `got ${String(rules[0]?.action)}`);
      ok("1: saved resource is git status *", rules[0]?.resource === "git status *", `got ${String(rules[0]?.resource)}`);
      ok("1: pending cleared", session.pending.size === 0, `got ${session.pending.size}`);
    }

    // 2) same prefix command auto-allows (direct and Script nested), no permission.asked
    {
      const { sm, internals, events, session } = makeManager();
      sm.setPermissionStore(store);

      const p1 = await internals.onPermission(session, {
        toolUses: [
          {
            confirmationType: "mcp_tool",
            toolUse: { id: "toolu_2", name: "niubash___niu_exec", input: { command: "git status" } },
          },
        ],
        options: [
          { label: "Proceed once", value: ToolConfirmationOutcome.ProceedOnce },
          { label: "Always", value: ToolConfirmationOutcome.ProceedAlwaysTools },
          { label: "Cancel", value: ToolConfirmationOutcome.Cancel },
        ],
      });
      ok("2: direct matching command auto-allows", p1 === ToolConfirmationOutcome.ProceedOnce, `got ${String(p1)}`);
      ok("2: no permission.asked for direct match", askedEvents(events).length === 0, `got ${askedEvents(events).length}`);

      const events2: Array<{ directory: string; event: OCEvent }> = [];
      const sm2 = new SessionManager((directory, event) => {
        events2.push({ directory, event });
      });
      sm2.setPermissionStore(store);
      const internals2 = sm2 as unknown as SessionManagerInternals;
      const session2: ManagedSessionLike = {
        info: { id: "ses_test_2", directory: session.info.directory },
        turn: { message: { id: "msg_test_2" }, tools: new Map() },
        pending: new Map(),
      };
      internals2.sessions.set(session2.info.id, session2);

      const p2 = await internals2.onPermission(session2, {
        toolUses: [
          {
            confirmationType: "script",
            toolUse: { id: "toolu_3", name: "Script", input: {} },
            details: {
              calls: [
                {
                  toolName: "niubash___niu_exec",
                  toolInput: { command: "git status -sb" },
                  confirmation: { type: "mcp_tool", serverName: "niubash", actualToolName: "niu_exec" },
                },
              ],
            },
          },
        ],
        options: [
          { label: "Proceed once", value: ToolConfirmationOutcome.ProceedOnce },
          { label: "Always", value: ToolConfirmationOutcome.ProceedAlwaysTools },
          { label: "Cancel", value: ToolConfirmationOutcome.Cancel },
        ],
      });
      ok("2: nested Script matching command auto-allows", p2 === ToolConfirmationOutcome.ProceedOnce, `got ${String(p2)}`);
      ok("2: no permission.asked for nested match", askedEvents(events2).length === 0, `got ${askedEvents(events2).length}`);
    }

    // 3) compound command is not auto-allowed
    {
      const { sm, internals, events, session } = makeManager();
      sm.setPermissionStore(store);

      const p = internals.onPermission(session, {
        toolUses: [
          {
            confirmationType: "mcp_tool",
            toolUse: { id: "toolu_4", name: "niubash___niu_exec", input: { command: "git status && rm -rf /tmp/x" } },
          },
        ],
        options: [
          { label: "Proceed once", value: ToolConfirmationOutcome.ProceedOnce },
          { label: "Always", value: ToolConfirmationOutcome.ProceedAlwaysTools },
          { label: "Cancel", value: ToolConfirmationOutcome.Cancel },
        ],
      });

      const asked = askedEvents(events);
      ok("3: compound command asks for approval", asked.length === 1, `got ${asked.length}`);
      deepEq("3: compound command patterns show real command", asked[0]?.patterns, ["git status && rm -rf /tmp/x"]);
      deepEq("3: compound command suggests both subcommand patterns", asked[0]?.always, ["git status *", "rm -rf /tmp/x"]);

      const reqId = asked[0]?.id ?? "";
      ok("3: reply once works", sm.replyPermission(reqId, "once") === true);
      const outcome = await p;
      ok("3: resolves proceed_once", outcome === ToolConfirmationOutcome.ProceedOnce, `got ${String(outcome)}`);
    }

    // 4) deleting rule restores prompt
    {
      const rules = store.activeForProject("C:/tmp/project-a");
      for (const r of rules) store.delete(r.id);
      ok("4: rules deleted", store.activeForProject("C:/tmp/project-a").length === 0);

      const { sm, internals, events, session } = makeManager();
      sm.setPermissionStore(store);
      const p = internals.onPermission(session, {
        toolUses: [
          {
            confirmationType: "mcp_tool",
            toolUse: { id: "toolu_5", name: "niubash___niu_exec", input: { command: "git status" } },
          },
        ],
        options: [
          { label: "Proceed once", value: ToolConfirmationOutcome.ProceedOnce },
          { label: "Always", value: ToolConfirmationOutcome.ProceedAlwaysTools },
          { label: "Cancel", value: ToolConfirmationOutcome.Cancel },
        ],
      });
      ok("4: prompt shown again after delete", askedEvents(events).length === 1, `got ${askedEvents(events).length}`);
      const reqId = askedEvents(events)[0]?.id ?? "";
      sm.replyPermission(reqId, "reject");
      const outcome = await p;
      ok("4: reject resolves cancel", outcome === ToolConfirmationOutcome.Cancel, `got ${String(outcome)}`);
    }

    // 5) non-Shell MCP tool with only proceed_always_tools resolves proceed_always_tools
    {
      const { sm, internals, events, session } = makeManager();
      sm.setPermissionStore(store);

      const p = internals.onPermission(session, {
        toolUses: [
          {
            confirmationType: "mcp_tool",
            toolUse: { id: "toolu_6", name: "some_mcp___do_thing", input: { foo: "bar" } },
            details: { some: "detail" },
          },
        ],
        options: [
          { label: "Proceed once", value: ToolConfirmationOutcome.ProceedOnce },
          { label: "Always this tool", value: ToolConfirmationOutcome.ProceedAlwaysTools },
          { label: "Cancel", value: ToolConfirmationOutcome.Cancel },
        ],
      });

      const asked = askedEvents(events);
      ok("5: non-shell MCP asks", asked.length === 1, `got ${asked.length}`);
      deepEq("5: always carries tool name pattern", asked[0]?.always, ["some_mcp___do_thing"]);

      const reqId = asked[0]?.id ?? "";
      ok("5: reply always accepted", sm.replyPermission(reqId, "always") === true);
      const outcome = await p;
      ok("5: resolves proceed_always_tools", outcome === ToolConfirmationOutcome.ProceedAlwaysTools, `got ${String(outcome)}`);
      ok("5: no bash rule written for MCP tool", store.activeForProject(session.info.directory).length === 0, `got ${store.activeForProject(session.info.directory).length}`);
    }

    // 6) ambiguous niubash command (file redirect / command substitution) omits save & never sends ProceedAlwaysTools
    {
      const { sm, internals, events, session } = makeManager();
      sm.setPermissionStore(store);

      const p = internals.onPermission(session, {
        toolUses: [
          {
            confirmationType: "mcp_tool",
            toolUse: { id: "toolu_7", name: "niubash___niu_exec", input: { command: "echo pwned > out.txt" } },
          },
        ],
        options: [
          { label: "Proceed once", value: ToolConfirmationOutcome.ProceedOnce },
          { label: "Always", value: ToolConfirmationOutcome.ProceedAlwaysTools },
          { label: "Cancel", value: ToolConfirmationOutcome.Cancel },
        ],
      });

      const asked = askedEvents(events);
      ok("6: ambiguous niubash asks", asked.length === 1, `got ${asked.length}`);
      deepEq("6: ambiguous niubash has empty always (no dead save rule)", asked[0]?.always, []);

      // Even if a client programmatically replies "always", must resolve ProceedOnce and save 0 rules.
      const reqId = asked[0]?.id ?? "";
      sm.replyPermission(reqId, "always");
      const outcome = await p;
      ok("6: resolves proceed_once (never proceed_always_tools)", outcome === ToolConfirmationOutcome.ProceedOnce, `got ${String(outcome)}`);
      ok("6: zero rules persisted for ambiguous command", store.activeForProject(session.info.directory).length === 0);
    }

    // 7) empty uses[] must not report allNiubash = true
    {
      const empty = extractNiubashCommands([]);
      ok("7: empty uses[] -> allNiubash is false", empty.allNiubash === false && empty.commands.length === 0);
    }

    // 8) configure() omits autonomyLevel when OCDROID_AUTONOMY is unset/empty/invalid, passes it when set
    {
      const prev = process.env.OCDROID_AUTONOMY;
      try {
        const { internals } = makeManager();
        const recorded: Array<Record<string, unknown>> = [];
        const fakeDroid = {
          updateSettings: async (settings: Record<string, unknown>) => {
            recorded.push(settings);
          },
        };

        delete process.env.OCDROID_AUTONOMY;
        await internals.configure(fakeDroid);
        ok("8: unset OCDROID_AUTONOMY omits autonomyLevel", !("autonomyLevel" in (recorded[0] ?? {})));

        process.env.OCDROID_AUTONOMY = "   ";
        await internals.configure(fakeDroid);
        ok("8: empty OCDROID_AUTONOMY omits autonomyLevel", !("autonomyLevel" in (recorded[1] ?? {})));

        process.env.OCDROID_AUTONOMY = "medium";
        await internals.configure(fakeDroid);
        ok("8: medium OCDROID_AUTONOMY passes medium", recorded[2]?.autonomyLevel === "medium", `got ${String(recorded[2]?.autonomyLevel)}`);

        process.env.OCDROID_AUTONOMY = "invalid-level";
        await internals.configure(fakeDroid);
        ok("8: invalid OCDROID_AUTONOMY omits autonomyLevel", !("autonomyLevel" in (recorded[3] ?? {})));
      } finally {
        if (prev === undefined) delete process.env.OCDROID_AUTONOMY;
        else process.env.OCDROID_AUTONOMY = prev;
      }
    }

    // 9) violations and alwaysAsk calls are neither auto-approved nor saveable
    {
      const violations: Array<{ name: string; use: Record<string, unknown> }> = [
        {
          name: "direct sandbox violation",
          use: {
            confirmationType: "sandbox_violation",
            toolUse: { id: "toolu_8", name: "niubash___niu_exec", input: { command: "git status" } },
          },
        },
        ...["sandbox_violation", "droid_shield_violation", "mcp_tool"].map((type) => ({
          name: type === "mcp_tool" ? "nested alwaysAsk" : `nested ${type}`,
          use: {
            confirmationType: "script",
            toolUse: { id: "toolu_9", name: "Script", input: {} },
            details: {
              calls: [
                {
                  toolName: "niubash___niu_exec",
                  toolInput: { command: "git status" },
                  confirmation: { type },
                  ...(type === "mcp_tool" ? { alwaysAsk: true } : {}),
                },
              ],
            },
          },
        })),
      ];

      for (const v of violations) {
        const { sm, internals, events, session } = makeManager();
        sm.setPermissionStore(store);
        for (const r of store.activeForProject(session.info.directory)) store.delete(r.id);
        store.add({ projectID: session.info.directory, action: "bash", resource: "git status *" });

        const p = internals.onPermission(session, {
          toolUses: [v.use],
          options: [{ label: "Proceed once", value: ToolConfirmationOutcome.ProceedOnce }],
        });
        const asked = askedEvents(events);
        ok(`9: ${v.name} asks despite a saved rule`, asked.length === 1, `got ${asked.length}`);
        deepEq(`9: ${v.name} offers no always`, asked[0]?.always, []);
        sm.replyPermission(asked[0]?.id ?? "", "reject");
        await p;
      }
    }

    console.log(`\n== Summary ==`);
    console.log(`  ${checks - failures}/${checks} passed, ${failures} failed`);
    if (failures > 0) process.exit(1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
