/**
 * W1-A: shell-rules unit tests.
 *
 *   npx tsx contrib/shell-rules.test.ts
 */

import {
  matchesPattern,
  matchesSavedCommand,
  splitShellCommands,
  suggestSavePatterns,
} from "../src/shell-rules.js";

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

function testSplitBasic(): void {
  console.log("\n== split: basic ==");

  deepEq("single command", splitShellCommands("git status"), {
    commands: ["git status"],
    ambiguous: false,
  });

  deepEq("pipe", splitShellCommands("ls -la | grep foo"), {
    commands: ["ls -la", "grep foo"],
    ambiguous: false,
  });

  deepEq("pipe with |&", splitShellCommands("cmd1 |& cmd2"), {
    commands: ["cmd1", "cmd2"],
    ambiguous: false,
  });

  deepEq("&& chain", splitShellCommands("git status && echo ok"), {
    commands: ["git status", "echo ok"],
    ambiguous: false,
  });

  deepEq("|| chain", splitShellCommands("a || b"), {
    commands: ["a", "b"],
    ambiguous: false,
  });

  deepEq("semicolon", splitShellCommands("a; b; c"), {
    commands: ["a", "b", "c"],
    ambiguous: false,
  });

  deepEq("newline split", splitShellCommands("echo hi\necho bye"), {
    commands: ["echo hi", "echo bye"],
    ambiguous: false,
  });

  deepEq("mixed operators", splitShellCommands("a && b || c; d | e"), {
    commands: ["a", "b", "c", "d", "e"],
    ambiguous: false,
  });

  deepEq("background & splits", splitShellCommands("sleep 1 & echo done"), {
    commands: ["sleep 1", "echo done"],
    ambiguous: false,
  });

  deepEq("empty segments discarded", splitShellCommands("  ;  echo hi ;; "), {
    commands: ["echo hi"],
    ambiguous: false,
  });
}

function testSplitQuotes(): void {
  console.log("\n== split: quotes ==");

  deepEq("double quotes with semicolon not split", splitShellCommands('echo "a; b" && echo c'), {
    commands: ['echo "a; b"', "echo c"],
    ambiguous: false,
  });

  deepEq("double quotes with && not split", splitShellCommands('echo "a && b"'), {
    commands: ['echo "a && b"'],
    ambiguous: false,
  });

  deepEq("single quotes with operators not split", splitShellCommands("echo 'a | b; c'"), {
    commands: ["echo 'a | b; c'"],
    ambiguous: false,
  });

  deepEq("escaped quote in double quotes", splitShellCommands('echo "he said \\"hi\\""'), {
    commands: ['echo "he said \\"hi\\""'],
    ambiguous: false,
  });

  deepEq("backslash outside quotes", splitShellCommands("echo foo\\;bar"), {
    commands: ["echo foo\\;bar"],
    ambiguous: false,
  });
}

function testSplitAmbiguous(): void {
  console.log("\n== split: ambiguous ==");

  const cases: Array<{ name: string; cmd: string; reasonPart: string }> = [
    { name: "unterminated single quote", cmd: "echo 'oops", reasonPart: "unterminated single quote" },
    { name: "unterminated double quote", cmd: 'echo "oops', reasonPart: "unterminated double quote" },
    { name: "command substitution $()", cmd: "echo $(whoami)", reasonPart: "$(" },
    { name: "command substitution $() in double quotes", cmd: 'echo "$(whoami)"', reasonPart: "$(" },
    { name: "backtick substitution", cmd: "echo `id`", reasonPart: "backtick" },
    { name: "backtick in double quotes", cmd: 'echo "`id`"', reasonPart: "backtick" },
    { name: "process substitution <()", cmd: "diff <(cat a) b", reasonPart: "<(" },
    { name: "process substitution >()", cmd: "tee >(cat)", reasonPart: ">(" },
    { name: "subshell ( )", cmd: "(cd /tmp && ls)", reasonPart: "parentheses" },
    { name: "heredoc <<", cmd: "cat <<EOF\nhi\nEOF", reasonPart: "heredoc" },
  ];

  for (const c of cases) {
    const r = splitShellCommands(c.cmd);
    ok(`${c.name} -> ambiguous`, r.ambiguous === true, `got ambiguous=${r.ambiguous}`);
    ok(`${c.name} -> reason`, typeof r.reason === "string" && r.reason.toLowerCase().includes(c.reasonPart.toLowerCase()), `reason=${r.reason ?? "(none)"}`);
    ok(`${c.name} -> no commands`, r.commands.length === 0, `commands=${JSON.stringify(r.commands)}`);
  }
}

function testSplitEnvAssignments(): void {
  console.log("\n== split: env assignment stripping ==");

  deepEq("leading env stripped", splitShellCommands("FOO=bar git status"), {
    commands: ["git status"],
    ambiguous: false,
  });

  deepEq("multiple envs stripped", splitShellCommands("A=1 B=two cmd --flag"), {
    commands: ["cmd --flag"],
    ambiguous: false,
  });

  deepEq("only assignments preserved", splitShellCommands("FOO=bar BAZ=qux"), {
    commands: ["FOO=bar BAZ=qux"],
    ambiguous: false,
  });

  deepEq("env in chained command", splitShellCommands("FOO=1 git status && BAR=2 npm test"), {
    commands: ["git status", "npm test"],
    ambiguous: false,
  });
}

function testSuggest(): void {
  console.log("\n== suggestSavePatterns ==");

  deepEq("single command no args", suggestSavePatterns("ls"), ["ls"]);
  deepEq("single command with args", suggestSavePatterns("ls -la /tmp"), ["ls *"]);

  deepEq("git subcommand", suggestSavePatterns("git status -s"), ["git status *"]);
  deepEq("git subcommand no extra args", suggestSavePatterns("git status"), ["git status *"]);
  deepEq("npm run", suggestSavePatterns("npm run build -- --watch"), ["npm run *"]);
  deepEq("docker compose", suggestSavePatterns("docker compose up -d"), ["docker compose *"]);
  deepEq("python -m style (2nd non-dash)", suggestSavePatterns("python script.py arg"), ["python script.py *"]);

  deepEq("pipe yields multiple patterns", suggestSavePatterns("ls -la | grep foo"), ["ls *", "grep *"]);
  deepEq("chain dedupes", suggestSavePatterns("git status && git status -s"), ["git status *"]);
  deepEq("mixed chain", suggestSavePatterns("git status && rm -rf /tmp/x"), ["git status *", "rm *"]);

  deepEq("newline split", suggestSavePatterns("echo hi\necho bye"), ["echo *"]);

  // Ambiguous -> exact only
  deepEq("ambiguous $(...) falls back to exact", suggestSavePatterns("echo $(whoami)"), ["echo $(whoami)"]);
  deepEq("ambiguous heredoc falls back to exact", suggestSavePatterns("cat <<EOF\nhi\nEOF"), ["cat <<EOF\nhi\nEOF"]);
  deepEq("ambiguous backtick falls back to exact", suggestSavePatterns("echo `id`"), ["echo `id`"]);

  // Empty/whitespace
  deepEq("empty string", suggestSavePatterns("   "), []);
}

function testMatchesPattern(): void {
  console.log("\n== matchesPattern ==");

  // Exact
  ok("exact match", matchesPattern("git status", "git status"));
  ok("exact no match", !matchesPattern("git status -s", "git status"));
  ok("exact normalized whitespace", matchesPattern("git   status", "git status"));

  // Tail *
  ok("git status * matches git status", matchesPattern("git status", "git status *"));
  ok("git status * matches git status -s", matchesPattern("git status -s", "git status *"));
  ok("git status * does NOT match git statusx", !matchesPattern("git statusx", "git status *"));
  ok("git * matches git status", matchesPattern("git status", "git *"));
  ok("git * does NOT match gitk", !matchesPattern("gitk", "git *"));
  ok("git * matches bare git (prefix exact)", matchesPattern("git", "git *"));

  // general *
  ok("* matches anything", matchesPattern("whatever --flag", "*"));
  ok("prefix*suffix general", matchesPattern("git-status", "git-*"));
  ok("general * middle", matchesPattern("echo hello world", "echo * world"));

  // Quoted content preserved during normalization
  ok("quoted spaces preserved", matchesPattern('echo "a  b"', 'echo "a  b"'));
}

function testMatchesSavedCommand(): void {
  console.log("\n== matchesSavedCommand ==");

  const gitStatusRule = [{ action: "bash", resource: "git status *" }];
  const gitAnyRule = [{ action: "bash", resource: "git *" }];
  const multiRules = [
    { action: "bash", resource: "git status *" },
    { action: "bash", resource: "rm *" },
  ];

  ok("single command allowed", matchesSavedCommand("git status", gitStatusRule));
  ok("single command with args allowed", matchesSavedCommand("git status -s", gitStatusRule));
  ok("single command not allowed", !matchesSavedCommand("rm -rf /tmp/x", gitStatusRule));

  ok("pipe allowed when all segments allowed", matchesSavedCommand("git status | grep foo", [
    { action: "bash", resource: "git status *" },
    { action: "bash", resource: "grep *" },
  ]));
  ok("pipe denied when one segment not allowed", !matchesSavedCommand("git status | rm -rf /", [
    { action: "bash", resource: "git status *" },
  ]));

  ok("git * does NOT allow gitk", !matchesSavedCommand("gitk", gitAnyRule));
  ok("git * allows git status", matchesSavedCommand("git status", gitAnyRule));

  ok("chain: only git status allowed => git status && rm -rf denied", !matchesSavedCommand("git status && rm -rf /tmp/x", gitStatusRule));
  ok("chain: both allowed => ok", matchesSavedCommand("git status && rm -rf /tmp/x", multiRules));
  ok("chain: all three allowed", matchesSavedCommand("git status && rm -rf /tmp/x; git status -sb", multiRules));

  // Ambiguous commands must return false
  ok("ambiguous $(whoami) denied", !matchesSavedCommand("echo $(whoami)", [{ action: "bash", resource: "*" }]));
  ok("ambiguous backtick denied", !matchesSavedCommand("echo `id`", [{ action: "bash", resource: "*" }]));
  ok("ambiguous <() denied", !matchesSavedCommand("diff <(cat a) b", [{ action: "bash", resource: "*" }]));
  ok("ambiguous heredoc denied", !matchesSavedCommand("cat <<EOF\nhi\nEOF", [{ action: "bash", resource: "*" }]));
  ok("ambiguous unclosed quote denied", !matchesSavedCommand("echo 'oops", [{ action: "bash", resource: "*" }]));

  // action filtering
  ok("action filter default bash", !matchesSavedCommand("git status", [{ action: "write", resource: "git status *" }]));
  ok("action filter explicit", matchesSavedCommand("git status", [{ action: "tool", resource: "git status *" }], "tool"));

  // empty command
  ok("empty command denied", !matchesSavedCommand("   ", gitStatusRule));

  // env assignment stripped before match
  ok("env prefix stripped then matched", matchesSavedCommand("FOO=bar git status -s", gitStatusRule));

  // newline split
  ok("newline chain allowed when both match", matchesSavedCommand("git status\ngit status -s", gitStatusRule));

  // Redirections, comments, and flag-before-subcommand regressions
  deepEq("2>&1 kept intact (not split on &)", splitShellCommands("git status 2>&1"), {
    commands: ["git status 2>&1"],
    ambiguous: false,
  });
  deepEq("2>/dev/null 1>&2 kept intact", splitShellCommands("git status 2>/dev/null 1>&2"), {
    commands: ["git status 2>/dev/null 1>&2"],
    ambiguous: false,
  });
  deepEq("comments ignored", splitShellCommands("# check repo\ngit status # trailing"), {
    commands: ["git status"],
    ambiguous: false,
  });
  deepEq("2>&1 suggest pattern stays clean", suggestSavePatterns("git status 2>&1"), ["git status *"]);
  ok("2>&1 matches git status *", matchesSavedCommand("git status 2>&1", gitStatusRule));

  ok("file redirect > blocked as ambiguous", splitShellCommands("echo hi > out.txt").ambiguous === true);
  ok("file redirect >> blocked as ambiguous", splitShellCommands("echo hi >> out.txt").ambiguous === true);
  ok("file redirect &> blocked as ambiguous", splitShellCommands("echo hi &> out.txt").ambiguous === true);
  ok("file redirect > denied even with echo *", !matchesSavedCommand("echo hi > ~/.bashrc", [{ action: "bash", resource: "echo *" }]));
  ok("file redirect >> denied even with *", !matchesSavedCommand("echo hi >> out.txt", [{ action: "bash", resource: "*" }]));

  const gitFlagPats = suggestSavePatterns("git -C /repo status");
  deepEq("git -C /repo status suggests git * (not git /repo *)", gitFlagPats, ["git *"]);
  ok("suggested pattern for git -C matches itself", matchesSavedCommand("git -C /repo status", gitFlagPats.map((r) => ({ action: "bash", resource: r }))));

  // Quoted command heads, quoted assignments, and multiline wildcard matching
  const quotedNodeCmd = "NODE=\"C:/Program Files/node/node.exe\"\n\"$NODE\" -e 'console.log(1)\nconsole.log(2)'";
  const quotedNodePats = suggestSavePatterns(quotedNodeCmd);
  deepEq("quoted NODE assignment + call suggests unquoted patterns", quotedNodePats, [
    "NODE=C:/Program Files/node/node.exe",
    "$NODE *",
  ]);
  ok(
    "quoted NODE assignment + multiline call matches its own suggested rules",
    matchesSavedCommand(quotedNodeCmd, quotedNodePats.map((r) => ({ action: "bash", resource: r }))),
  );
  ok(
    "quoted executable with spaces matches unquoted rule",
    matchesSavedCommand(
      "\"D:/Program Files/Python/3145/python.exe\" -c 'print(1)\nprint(2)'",
      [{ action: "bash", resource: "D:/Program Files/Python/3145/python.exe *" }],
    ),
  );
  ok(
    "quoted executable prefix still respects word boundary",
    !matchesSavedCommand("\"$NODEX\" -e '1'", [{ action: "bash", resource: "$NODE *" }]),
  );
  ok(
    "unquoted multi-token path does not match quoted executable rule",
    !matchesSavedCommand("D:/Program Files/other", [{ action: "bash", resource: "D:/Program Files/Python/3145/python.exe *" }]),
  );
  ok(
    "quoted git command and subcommand match git status *",
    matchesSavedCommand("\"git\" \"status\" --short", [{ action: "bash", resource: "git status *" }]),
  );
  ok(
    "git with quoted subcommand matches git status *",
    matchesSavedCommand("git \"status\" --short", [{ action: "bash", resource: "git status *" }]),
  );
  ok(
    "quoted git with -C flag matches git *",
    matchesSavedCommand("\"git\" -C /repo status", [{ action: "bash", resource: "git *" }]),
  );
  ok(
    "quoted spaces in non-head argument remain strict",
    !matchesPattern('echo "a  b"', 'echo "a b"'),
  );
  ok(
    "wildcard pattern matches across newlines",
    matchesPattern("python3 -c 'a\nb'", "python* *"),
  );
  ok(
    "non-trailing wildcard glob matches across newlines",
    matchesPattern("python3 -c 'a\nb'", "python3 -c *"),
  );
}

function main(): void {
  console.log("W1-A shell-rules tests");
  testSplitBasic();
  testSplitQuotes();
  testSplitAmbiguous();
  testSplitEnvAssignments();
  testSuggest();
  testMatchesPattern();
  testMatchesSavedCommand();

  console.log(`\n${checks} checks, ${failures} failures`);
  if (failures > 0) process.exit(1);
}

main();
