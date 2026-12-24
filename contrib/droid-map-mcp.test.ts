/**
 * W1-C regression tests: niubash exec mapped to bash + JSON unpack + Skill card metadata.
 *
 *   npx tsx contrib/droid-map-mcp.test.ts
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatToolOutput,
  isNiubashExecTool,
  mapTool,
  parseDroidSessionFile,
  toolMetadata,
} from "../src/droid-map.js";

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

function eq(name: string, actual: unknown, expected: unknown): void {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  ok(name, pass, pass ? "" : `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
}

function testIsNiubashExecTool(): void {
  console.log("\n-- isNiubashExecTool --");
  ok("triple underscore", isNiubashExecTool("niubash___niu_exec") === true);
  ok("double underscore", isNiubashExecTool("niubash__niu_exec") === true);
  ok("mcp colon form", isNiubashExecTool("mcp:niubash/niu_exec") === true);
  ok("job_status not exec", isNiubashExecTool("niubash___niu_job_status") === false);
  ok("undefined", isNiubashExecTool(undefined) === false);
  ok("other tool", isNiubashExecTool("Execute") === false);
}

function testMapTool(): void {
  console.log("\n-- mapTool --");

  const niu = mapTool("niubash___niu_exec", { command: "echo hi", cwd: "C:/repo" });
  eq("niubash___niu_exec -> bash", niu.tool, "bash");
  eq("niubash command preserved", niu.input.command, "echo hi");
  eq("niubash description with cwd", niu.input.description, "niubash (C:/repo)");
  eq("niubash title uses command", niu.title, "echo hi");

  const niu2 = mapTool("niubash__niu_exec", { command: "ls" });
  eq("niubash__niu_exec -> bash", niu2.tool, "bash");
  eq("niubash description no cwd", niu2.input.description, "niubash");

  const niu3 = mapTool("mcp:niubash/niu_exec", { command: "pwd" });
  eq("mcp:niubash/niu_exec -> bash", niu3.tool, "bash");

  const job = mapTool("niubash___niu_job_status", { jobId: "j1" });
  eq("job_status keeps original name", job.tool, "niubash___niu_job_status");
  eq("job_status title is name", job.title, "niubash___niu_job_status");

  const skill = mapTool("Skill", { skill: "niubash" });
  eq("Skill -> skill", skill.tool, "skill");
  eq("Skill input.name", skill.input.name, "niubash");
  eq("Skill title", skill.title, "niubash");

  const skillByName = mapTool("Skill", { name: "report" });
  eq("Skill name fallback", skillByName.input.name, "report");
  eq("Skill title fallback", skillByName.title, "report");

  const skillMissing = mapTool("Skill", {});
  eq("Skill missing name no undefined prop", Object.prototype.hasOwnProperty.call(skillMissing.input, "name"), false);
  eq("Skill missing title default", skillMissing.title, "skill");
}

function testToolMetadata(): void {
  console.log("\n-- toolMetadata --");
  eq("skill metadata has name", toolMetadata("skill", "", { name: "niubash" }), { name: "niubash" });
  eq("skill metadata from skill field", toolMetadata("skill", "", { skill: "niubash" }), { name: "niubash" });
  eq("skill metadata missing name", toolMetadata("skill", "", {}), {});
  eq("skill metadata no input", toolMetadata("skill", ""), {});
  eq("question metadata unchanged", JSON.stringify(toolMetadata("question", "[answer] yes")).includes("\"answers\""), true);
}

function testFormatToolOutput(): void {
  console.log("\n-- formatToolOutput --");

  const normal = JSON.stringify({ mode: "foreground", output: "hello\nworld", exitCode: 0 });
  eq("foreground normal", formatToolOutput("niubash___niu_exec", "bash", normal), "hello\nworld");

  const ansi = JSON.stringify({ mode: "foreground", output: "\u001b[31mred\u001b[0m\nline2", exitCode: 0 });
  eq("foreground multiline ANSI", formatToolOutput("niubash__niu_exec", "bash", ansi), "\u001b[31mred\u001b[0m\nline2");

  const nonZero = JSON.stringify({ mode: "foreground", output: "oops", exitCode: 2 });
  eq("non-zero exit", formatToolOutput("niubash___niu_exec", "bash", nonZero), "oops\n[exit 2]");

  const truncated = JSON.stringify({
    mode: "foreground",
    output: "partial",
    exitCode: 0,
    truncated: true,
    outputFile: "C:/tmp/out.txt",
  });
  eq(
    "truncated with outputFile",
    formatToolOutput("mcp:niubash/niu_exec", "bash", truncated),
    "partial\n[truncated C:/tmp/out.txt]",
  );

  const truncatedNoFile = JSON.stringify({ mode: "foreground", output: "partial", exitCode: 0, truncated: true });
  eq("truncated no file", formatToolOutput("niubash___niu_exec", "bash", truncatedNoFile), "partial\n[truncated]");

  const timedOut = JSON.stringify({ mode: "foreground", output: "slow", exitCode: null, timedOut: true });
  eq("timed out null exit", formatToolOutput("niubash___niu_exec", "bash", timedOut), "slow\n[timed out]");

  const bg = JSON.stringify({ mode: "background", jobId: "job-1", pid: 1234, status: "running", logFile: "C:/tmp/job.log" });
  eq(
    "background summary",
    formatToolOutput("niubash___niu_exec", "bash", bg),
    "[background job job-1, pid=1234, status=running, log=C:/tmp/job.log]",
  );

  const bgNoLog = JSON.stringify({ mode: "background", jobId: "job-2", pid: 99 });
  eq("background default status", formatToolOutput("niubash___niu_exec", "bash", bgNoLog), "[background job job-2, pid=99, status=running]");

  const bgWithOutput = JSON.stringify({ mode: "background", jobId: "job-3", pid: 1, output: "already there" });
  eq("background with output returns output", formatToolOutput("niubash___niu_exec", "bash", bgWithOutput), "already there");

  const plain = "plain text output";
  eq("plain non-json", formatToolOutput("niubash___niu_exec", "bash", plain), plain);

  const notNiuJson = JSON.stringify({ foo: "bar" });
  eq("json but not niu_exec", formatToolOutput("niubash___niu_exec", "bash", notNiuJson), notNiuJson);

  const otherTool = JSON.stringify({ mode: "foreground", output: "x", exitCode: 0 });
  eq("non-niubash tool untouched", formatToolOutput("Execute", "bash", otherTool), otherTool);

  const fallback = JSON.stringify({ mode: "foreground", output: "fallback", exitCode: 0 });
  eq("fallback trigger undefined rawName+bash+json", formatToolOutput(undefined, "bash", fallback), "fallback");
}

function testParseDroidSessionFile(): void {
  console.log("\n-- parseDroidSessionFile replay --");
  const dir = mkdtempSync(join(tmpdir(), "droid-map-mcp-"));
  const file = join(dir, "session.jsonl");
  try {
    const lines = [
      JSON.stringify({
        type: "message",
        id: "u1",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "run it" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "assistant",
          modelId: "test-model",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "niubash___niu_exec",
              input: { command: "echo hello", cwd: "C:/repo" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "u2",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: JSON.stringify({ mode: "foreground", output: "hello\n", exitCode: 0 }),
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "a2",
        timestamp: "2026-01-01T00:00:03.000Z",
        message: {
          role: "assistant",
          modelId: "test-model",
          content: [
            {
              type: "tool_use",
              id: "toolu_2",
              name: "niubash___niu_exec",
              input: { command: "false" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "u3",
        timestamp: "2026-01-01T00:00:04.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_2",
              content: JSON.stringify({ mode: "foreground", output: "", exitCode: 1 }),
            },
          ],
        },
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n", "utf8");

    const msgs = parseDroidSessionFile(
      file,
      "ses_test",
      "C:/repo",
      "droid",
      { providerID: "droid", modelID: "fallback" },
      "droid",
    );

    const assistants = msgs.filter((m) => m.info.role === "assistant");
    ok("has assistant message", assistants.length === 1, `got ${assistants.length}`);

    const tools = assistants.flatMap((m) => m.parts).filter((p) => p.type === "tool");
    ok("has tool parts", tools.length === 2, `got ${tools.length}`);

    const t1 = tools[0];
    ok("t1 is tool", t1?.type === "tool");
    if (t1?.type === "tool") {
      eq("t1 mapped to bash", t1.tool, "bash");
      eq("t1 input.command", (t1.state as { input: Record<string, unknown> }).input.command, "echo hello");
      eq("t1 input.description", (t1.state as { input: Record<string, unknown> }).input.description, "niubash (C:/repo)");
      ok("t1 completed", t1.state.status === "completed");
      if (t1.state.status === "completed") {
        eq("t1 output unpacked", t1.state.output, "hello\n");
      }
    }

    const t2 = tools[1];
    ok("t2 is tool", t2?.type === "tool");
    if (t2?.type === "tool") {
      eq("t2 mapped to bash", t2.tool, "bash");
      ok("t2 completed", t2.state.status === "completed");
      if (t2.state.status === "completed") {
        eq("t2 output shows exit code", t2.state.output, "\n[exit 1]");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function testParseSkillReplay(): void {
  console.log("\n-- parseDroidSessionFile Skill replay --");
  const dir = mkdtempSync(join(tmpdir(), "droid-map-skill-"));
  const file = join(dir, "session.jsonl");
  try {
    const lines = [
      JSON.stringify({
        type: "message",
        id: "u1",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "use skill" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "assistant",
          modelId: "test-model",
          content: [
            { type: "tool_use", id: "toolu_s1", name: "Skill", input: { skill: "niubash" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "u2",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_s1", content: "skill loaded" }],
        },
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n", "utf8");

    const msgs = parseDroidSessionFile(file, "ses_skill", "C:/repo", "droid", { providerID: "droid", modelID: "fallback" }, "droid");
    const tools = msgs.flatMap((m) => m.parts).filter((p) => p.type === "tool");
    ok("has 1 tool", tools.length === 1, `got ${tools.length}`);
    const t = tools[0];
    if (t?.type === "tool") {
      eq("skill tool name", t.tool, "skill");
      eq("skill input.name", (t.state as { input: Record<string, unknown> }).input.name, "niubash");
      ok("completed", t.state.status === "completed");
      if (t.state.status === "completed") {
        eq("skill metadata.name", (t.state.metadata as Record<string, unknown>).name, "niubash");
        eq("skill output", t.state.output, "skill loaded");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(): void {
  testIsNiubashExecTool();
  testMapTool();
  testToolMetadata();
  testFormatToolOutput();
  testParseDroidSessionFile();
  testParseSkillReplay();

  console.log(`\n${checks} checks, ${failures} failures`);
  if (failures > 0) process.exit(1);
}

main();
