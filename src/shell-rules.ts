/**
 * Shell command splitter and pattern matcher for bash permission rules.
 *
 * Hand-written state-machine lexer (no external deps). It is intentionally
 * conservative: constructs that make per-subcommand approval unsafe are
 * reported as `ambiguous: true` so callers can fall back to exact-match only.
 */

export interface ShellSplitResult {
  commands: string[];
  ambiguous: boolean;
  reason?: string;
}

interface LexResult {
  segments: string[];
  ambiguous: boolean;
  reason?: string;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// `${!name}` is left out on purpose: indirect expansion can execute a subscript held in the variable.
const SIMPLE_PARAM_RE = /^\$\{#?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?])(?:\[(?:[0-9]+|[@*])\])?\}/;

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r";
}

function isTokenBoundary(command: string, index: number): boolean {
  if (index >= command.length) return true;
  const ch = command[index] as string;
  return isSpace(ch) || ch === "\n" || ch === ";" || ch === "|" || ch === "&";
}

/** Matches fd duplication target like `1`, `2`, `-` after `>&` or `<&`. Returns end index or -1. */
function matchFdDupTarget(command: string, start: number): number {
  let j = start;
  while (j < command.length && isSpace(command[j] as string)) j++;
  if (j >= command.length) return -1;
  if (command[j] === "-" && isTokenBoundary(command, j + 1)) return j + 1;
  const digitStart = j;
  while (j < command.length && command[j]! >= "0" && command[j]! <= "9") j++;
  if (j > digitStart && isTokenBoundary(command, j)) return j;
  return -1;
}

/** Matches `/dev/null` redirection target (optionally quoted). Returns end index or -1. */
function matchDevNullTarget(command: string, start: number): number {
  let j = start;
  while (j < command.length && isSpace(command[j] as string)) j++;
  for (const literal of ["/dev/null", '"/dev/null"', "'/dev/null'"]) {
    if (command.startsWith(literal, j) && isTokenBoundary(command, j + literal.length)) {
      return j + literal.length;
    }
  }
  return -1;
}

function pushSegment(segments: string[], raw: string): void {
  const trimmed = raw.trim();
  if (trimmed.length > 0) segments.push(trimmed);
}

/** Constructs whose body may hide quotes, comments or nested commands from this lexer. */
function unsupportedExpansion(command: string, i: number): string | undefined {
  const ch = command[i];
  if ((ch === "$" || ch === "<" || ch === ">") && command.startsWith("\\\n", i + 1)) {
    return "line continuation inside an operator";
  }
  if (ch !== "$") return undefined;
  if (command[i + 1] === "[") return "arithmetic expansion $[";
  if (command[i + 1] === "{" && !SIMPLE_PARAM_RE.test(command.slice(i))) return "complex parameter expansion ${...}";
  return undefined;
}

function endsWithUnescapedSpace(text: string): boolean {
  if (!isSpace(text[text.length - 1] ?? "")) return false;
  let backslashes = 0;
  while (text[text.length - 2 - backslashes] === "\\") backslashes++;
  return backslashes % 2 === 0;
}

/**
 * Split a raw command line on unquoted shell control operators.
 * Tracks single quotes, double quotes, and backslash escapes.
 * Flags substitutions, subshell parens, heredocs and complex expansions as ambiguous.
 */
function lexSplit(command: string): LexResult {
  const segments: string[] = [];
  let cur = "";
  let i = 0;
  let mode: "normal" | "single" | "double" = "normal";
  let continued = false;

  while (i < command.length) {
    const ch = command[i] as string;
    const next = i + 1 < command.length ? (command[i + 1] as string) : "";

    if (mode === "single") {
      cur += ch;
      if (ch === "'") mode = "normal";
      i++;
      continue;
    }

    if (mode === "double") {
      if (ch === "\\") {
        if (next === "\n") {
          continued = true;
          i += 2;
          continue;
        }
        // Consume backslash and the following char (if any) so \" doesn't close the quote.
        cur += ch;
        if (i + 1 < command.length) {
          cur += command[i + 1] as string;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === "`") {
        return { segments: [], ambiguous: true, reason: "command substitution (backtick) in double quotes" };
      }
      if (ch === "$" && next === "(") {
        return { segments: [], ambiguous: true, reason: "command substitution $(...) in double quotes" };
      }
      const unsupported = unsupportedExpansion(command, i);
      if (unsupported !== undefined) return { segments: [], ambiguous: true, reason: unsupported };
      cur += ch;
      if (ch === '"') mode = "normal";
      i++;
      continue;
    }

    // normal mode
    if (ch === "\\") {
      if (next === "\n") {
        continued = true;
        i += 2;
        continue;
      }
      cur += ch;
      if (i + 1 < command.length) {
        cur += command[i + 1] as string;
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (ch === "'") {
      mode = "single";
      cur += ch;
      i++;
      continue;
    }

    if (ch === '"') {
      mode = "double";
      cur += ch;
      i++;
      continue;
    }

    if (ch === "`") {
      return { segments: [], ambiguous: true, reason: "command substitution (backtick)" };
    }

    if (ch === "$" && next === "(") {
      return { segments: [], ambiguous: true, reason: "command substitution $(...)" };
    }

    // `\'` does not end an ANSI-C string, so the single-quote state machine would desync.
    if (ch === "$" && next === "'") {
      return { segments: [], ambiguous: true, reason: "ANSI-C quoting $'...'" };
    }

    const unsupported = unsupportedExpansion(command, i);
    if (unsupported !== undefined) return { segments: [], ambiguous: true, reason: unsupported };

    if ((ch === "<" || ch === ">") && next === "(") {
      return { segments: [], ambiguous: true, reason: `process substitution ${ch}(` };
    }

    if (ch === "<" && next === "<") {
      return { segments: [], ambiguous: true, reason: "heredoc (<<)" };
    }

    if (ch === "(" || ch === ")") {
      return { segments: [], ambiguous: true, reason: "subshell/grouping parentheses" };
    }

    // Shell comments: # at start of segment or preceded by whitespace runs to end of line.
    if (ch === "#" && (cur.length === 0 || endsWithUnescapedSpace(cur))) {
      const newline = command.indexOf("\n", i);
      const end = newline === -1 ? command.length : newline;
      // Niubash reads quotes in such a comment as real quotes, unlike bash.
      if (continued && /['"]/.test(command.slice(i, end))) {
        return { segments: [], ambiguous: true, reason: "quoted comment after a line continuation" };
      }
      i = end;
      continue;
    }

    // Combined stdout+stderr redirection (&> / &>>): allow only /dev/null.
    if (ch === "&" && next === ">") {
      const opLen = command[i + 2] === ">" ? 3 : 2;
      const afterNull = matchDevNullTarget(command, i + opLen);
      if (afterNull !== -1) {
        cur += command.slice(i, afterNull);
        i = afterNull;
        continue;
      }
      return { segments: [], ambiguous: true, reason: "output redirection (&>)" };
    }

    // Input fd duplication (<&N / <&-): keep intact so & is not split as background operator.
    if (ch === "<" && next === "&") {
      const fdEnd = matchFdDupTarget(command, i + 2);
      if (fdEnd !== -1) {
        cur += command.slice(i, fdEnd);
        i = fdEnd;
        continue;
      }
    }

    // Output redirection (> / >> / >| / >&): allow safe fd dup (2>&1, >&2, >&-) and /dev/null only.
    if (ch === ">") {
      if (next === "&") {
        const fdEnd = matchFdDupTarget(command, i + 2);
        if (fdEnd !== -1) {
          cur += command.slice(i, fdEnd);
          i = fdEnd;
          continue;
        }
        return { segments: [], ambiguous: true, reason: "output redirection (>&)" };
      }
      const opLen = next === ">" || next === "|" ? 2 : 1;
      const afterNull = matchDevNullTarget(command, i + opLen);
      if (afterNull !== -1) {
        cur += command.slice(i, afterNull);
        i = afterNull;
        continue;
      }
      return { segments: [], ambiguous: true, reason: "output redirection (>)" };
    }

    // Separators (order matters: check multi-char first)
    if (ch === "&" && next === "&") {
      pushSegment(segments, cur);
      cur = "";
      i += 2;
      continue;
    }
    if (ch === "|" && next === "|") {
      pushSegment(segments, cur);
      cur = "";
      i += 2;
      continue;
    }
    if (ch === "|" && next === "&") {
      pushSegment(segments, cur);
      cur = "";
      i += 2;
      continue;
    }
    if (ch === "|") {
      pushSegment(segments, cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === "&") {
      pushSegment(segments, cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === ";") {
      pushSegment(segments, cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === "\n") {
      pushSegment(segments, cur);
      cur = "";
      i++;
      continue;
    }

    cur += ch;
    i++;
  }

  if (mode === "single") {
    return { segments: [], ambiguous: true, reason: "unterminated single quote" };
  }
  if (mode === "double") {
    return { segments: [], ambiguous: true, reason: "unterminated double quote" };
  }

  pushSegment(segments, cur);
  return { segments, ambiguous: false };
}

interface Token {
  raw: string; // as it appeared (may include quotes)
  value: string; // unquoted/decoded for word inspection
  start: number; // inclusive offset in segment
  end: number; // exclusive offset in segment
}

function tokenize(segment: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i] as string;
    if (isSpace(ch) || ch === "\n") {
      i++;
      continue;
    }
    const start = i;
    let raw = "";
    let value = "";
    let mode: "normal" | "single" | "double" = "normal";
    while (i < segment.length) {
      const c = segment[i] as string;
      if (mode === "normal") {
        if (isSpace(c) || c === "\n") break;
        if (c === "'") {
          mode = "single";
          raw += c;
          i++;
          continue;
        }
        if (c === '"') {
          mode = "double";
          raw += c;
          i++;
          continue;
        }
        if (c === "\\") {
          raw += c;
          if (i + 1 < segment.length) {
            const n = segment[i + 1] as string;
            raw += n;
            value += n;
            i += 2;
          } else {
            i++;
          }
          continue;
        }
        raw += c;
        value += c;
        i++;
        continue;
      }
      if (mode === "single") {
        raw += c;
        if (c === "'") {
          mode = "normal";
          i++;
          continue;
        }
        value += c;
        i++;
        continue;
      }
      // double
      raw += c;
      if (c === "\\") {
        if (i + 1 < segment.length) {
          const n = segment[i + 1] as string;
          raw += n;
          value += n;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (c === '"') {
        mode = "normal";
        i++;
        continue;
      }
      value += c;
      i++;
    }
    tokens.push({ raw, value, start, end: i });
  }
  return tokens;
}

/**
 * Strip leading env assignments (KEY=VALUE) from a command segment.
 * Returns the remaining command text (reconstructed from token raws), or the
 * original segment if the whole thing is assignments.
 */
function stripLeadingEnvAssignments(segment: string): string {
  const tokens = tokenize(segment);
  if (tokens.length === 0) return segment.trim();

  let firstNonAssign = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;
    if (ENV_ASSIGN_RE.test(t.raw) && ENV_KEY_RE.test(t.raw)) {
      // Looks like an assignment. Keep scanning.
      continue;
    }
    // Not an assignment - check if it's a bare KEY=VALUE where the value may be quoted in raw
    // e.g. FOO="bar" -> raw is FOO="bar", which matches ENV_ASSIGN_RE
    // Also handle FOO= (empty value)
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t.value)) {
      continue;
    }
    firstNonAssign = i;
    break;
  }

  if (firstNonAssign === -1) {
    // All tokens are assignments (or we never found a non-assignment). Preserve original segment.
    return segment.trim();
  }
  if (firstNonAssign === 0) {
    return segment.trim();
  }

  // Rebuild from the first non-assignment token onward using raw forms.
  const rest = tokens.slice(firstNonAssign).map((t) => t.raw);
  return rest.join(" ");
}

function normalizeCommandText(text: string): string {
  // Trim and collapse whitespace outside quotes, preserving quoted content.
  let out = "";
  let i = 0;
  let mode: "normal" | "single" | "double" = "normal";
  let pendingSpace = false;

  // trim leading
  let start = 0;
  while (start < text.length && isSpace(text[start] as string)) start++;
  let end = text.length;
  while (end > start && isSpace(text[end - 1] as string)) end--;
  i = start;

  while (i < end) {
    const ch = text[i] as string;
    if (mode === "normal") {
      if (isSpace(ch)) {
        pendingSpace = true;
        i++;
        continue;
      }
      if (pendingSpace && out.length > 0) {
        out += " ";
        pendingSpace = false;
      }
      pendingSpace = false;
      if (ch === "\\") {
        out += ch;
        if (i + 1 < end) {
          out += text[i + 1] as string;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === "'") {
        mode = "single";
        out += ch;
        i++;
        continue;
      }
      if (ch === '"') {
        mode = "double";
        out += ch;
        i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (mode === "single") {
      out += ch;
      if (ch === "'") mode = "normal";
      i++;
      continue;
    }
    // double
    if (ch === "\\") {
      out += ch;
      if (i + 1 < end) {
        out += text[i + 1] as string;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    out += ch;
    if (ch === '"') mode = "normal";
    i++;
  }
  // no trailing space to flush (we trimmed end)
  return out;
}

/** `lexSplit` after line-ending normalization; segments keep their env assignments. */
function lexCommand(command: string): LexResult {
  // Bash reads a bare CR as part of a word and `\` + CR as an escape, so neither can be normalized away.
  if (/\r(?!\n)|\\\r/.test(command)) {
    return { segments: [], ambiguous: true, reason: "carriage return that is not a line ending" };
  }
  return lexSplit(command.replace(/\r\n/g, "\n"));
}

export function splitShellCommands(command: string): ShellSplitResult {
  const lex = lexCommand(command);
  if (lex.ambiguous) {
    return {
      commands: [],
      ambiguous: true,
      reason: lex.reason ?? "ambiguous shell construct",
    };
  }

  const commands: string[] = [];
  for (const seg of lex.segments) {
    const stripped = stripLeadingEnvAssignments(seg);
    const finalCmd = stripped.trim().length > 0 ? stripped.trim() : seg.trim();
    if (finalCmd.length > 0) commands.push(finalCmd);
  }

  return { commands, ambiguous: false };
}

/*
 * Only the commands listed below may be remembered as `name *`. Everything else
 * (interpreters, wrappers, shell keywords, env-prefixed commands, unknown tools)
 * is remembered and matched as exact text, so a new tool is never approved by
 * prefix just because nobody thought to block it.
 */
const WILDCARD_COMMANDS = new Set([
  "basename", "cat", "cd", "cmp", "cut", "df", "diff", "dirname", "du", "echo", "false", "grep", "head", "ls",
  "mkdir", "popd", "pushd", "pwd", "readlink", "realpath", "sleep", "stat", "tail", "tr", "true", "type", "wc",
  "which", "whoami",
]);

const JS_PACKAGE_SUBCOMMANDS = new Set(["test", "ls", "list", "view", "outdated", "why"]);
const PIP_SUBCOMMANDS = new Set(["list", "show", "freeze", "check"]);

const WILDCARD_SUBCOMMANDS = new Map<string, ReadonlySet<string>>([
  ["git", new Set([
    "status", "log", "diff", "show", "add", "commit", "fetch", "ls-files", "rev-parse", "blame", "grep", "describe",
    "shortlog", "ls-tree", "cat-file", "merge-base", "rev-list",
  ])],
  ["npm", JS_PACKAGE_SUBCOMMANDS],
  ["pnpm", JS_PACKAGE_SUBCOMMANDS],
  ["yarn", JS_PACKAGE_SUBCOMMANDS],
  ["bun", JS_PACKAGE_SUBCOMMANDS],
  ["cargo", new Set(["build", "check", "test", "clippy", "tree", "metadata", "fmt"])],
  ["docker", new Set(["ps", "images", "logs", "inspect", "version", "info"])],
  ["kubectl", new Set(["get", "describe", "logs", "version"])],
  ["dotnet", new Set(["build", "test"])],
  ["pip", PIP_SUBCOMMANDS],
  ["pip3", PIP_SUBCOMMANDS],
  ["wpm", new Set(["installed", "search", "list"])],
  ["uv", new Set(["tree"])],
]);

const GH_GROUPS = new Set(["pr", "issue", "repo", "run", "release", "workflow"]);
const GH_VERBS = new Set(["view", "list", "status", "diff", "checks"]);

/** Flags that let an otherwise harmless command write files or run another program. */
interface UnsafeFlags {
  short?: string; // letters, also when clustered or with an attached value
  long?: string[]; // also matched by GNU-style abbreviations
  words?: string[];
}

const JS_PACKAGE_UNSAFE: UnsafeFlags = { long: ["--script-shell", "--node-options"] };

const UNSAFE_FLAGS = new Map<string, UnsafeFlags>([
  ["find", { words: ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"] }],
  ["fd", { short: "xX", long: ["--exec", "--exec-batch"] }],
  ["rg", { long: ["--pre", "--hostname-bin"] }],
  ["sort", { short: "o", long: ["--output", "--compress-program"] }],
  ["tree", { short: "o", long: ["--output"] }],
  ["printf", { short: "v" }],
  ["git", { long: ["--output", "--ext-diff", "--open-files-in-pager", "--upload-pack", "--receive-pack", "--exec"] }],
  ["npm", JS_PACKAGE_UNSAFE],
  ["pnpm", JS_PACKAGE_UNSAFE],
  ["yarn", JS_PACKAGE_UNSAFE],
  ["bun", JS_PACKAGE_UNSAFE],
  ["cargo", { long: ["--config"] }],
  ["kubectl", { long: ["--kubeconfig"] }],
]);

/**
 * True when the final arguments are unknown here: `$` or `{` outside single quotes, or an unquoted
 * glob, which a file named like a flag can turn into that flag (`-del*` -> `-delete`).
 */
function hasExpansion(segment: string): boolean {
  let mode: "normal" | "single" | "double" = "normal";
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (mode === "single") {
      if (ch === "'") mode = "normal";
    } else if (ch === "\\") {
      i++;
    } else if (ch === "$" || ch === "{" || (mode === "normal" && (ch === "*" || ch === "?" || ch === "["))) {
      return true;
    } else if (ch === '"') {
      mode = mode === "double" ? "normal" : "double";
    } else if (ch === "'" && mode === "normal") {
      mode = "single";
    }
  }
  return false;
}

function hasUnsafeFlag(args: string[], flags: UnsafeFlags): boolean {
  return args.some((arg) => {
    if (flags.words?.includes(arg)) return true;
    if (arg.startsWith("--")) {
      const name = arg.split("=", 1)[0] as string;
      return name.length > 2 && (flags.long?.some((flag) => flag.startsWith(name)) ?? false);
    }
    return arg.startsWith("-") && [...(flags.short ?? "")].some((letter) => arg.includes(letter));
  });
}

/** Whether a wildcard rule may approve this segment (env assignments not stripped). */
function isWildcardSafe(segment: string): boolean {
  const tokens = tokenize(segment);
  const head = tokens[0];
  // `=` in the head is an env prefix or assignment, which can change what runs.
  if (head === undefined || head.raw.includes("=")) return false;
  const name = head.value;
  if (WILDCARD_COMMANDS.has(name)) return true;
  if (hasExpansion(segment)) return false;

  const args = tokens.slice(1).map((t) => t.value);
  const [first = "", second = ""] = args;
  if (name === "command") return first === "-v" || first === "-V";
  if (name === "uniq") return args.every((a) => a.startsWith("-")); // `uniq in out` writes `out`
  if (name === "gh") return first === "search" || (GH_GROUPS.has(first) && GH_VERBS.has(second));

  const subcommands = WILDCARD_SUBCOMMANDS.get(name);
  const flags = UNSAFE_FLAGS.get(name);
  if (subcommands !== undefined) {
    // The subcommand must come first: `git -c ...` and `git -C dir ...` stay exact.
    if (!subcommands.has(first)) return false;
  } else if (flags === undefined) {
    return false;
  }
  if (flags !== undefined && hasUnsafeFlag(args, flags)) return false;
  if (name === "git" && first === "grep" && hasUnsafeFlag(args, { short: "O" })) return false;
  // A refspec (`src:dst`) lets fetch overwrite local branches.
  if (name === "git" && first === "fetch" && args.some((a) => a.includes(":"))) return false;
  return true;
}

/** An exact rule must not read back as a wildcard rule. */
function canBeExactRule(text: string): boolean {
  const normalized = normalizeCommandText(text);
  return normalized !== "*" && !normalized.endsWith(" *");
}

function suggestForSegment(segment: string): string {
  if (!isWildcardSafe(segment)) return segment;
  const words = tokenize(segment).map((t) => t.value);
  const [name = "", first = "", second = ""] = words;
  if (name === "gh") return first === "search" ? "gh search *" : `gh ${first} ${second} *`;
  if (name === "command" || WILDCARD_SUBCOMMANDS.has(name)) return `${name} ${first} *`;
  return words.length === 1 ? name : `${name} *`;
}

/** Returns [] when some part of the command cannot be remembered. */
export function suggestSavePatterns(command: string): string[] {
  const lex = lexCommand(command);
  if (lex.ambiguous || lex.segments.length === 0) {
    const trimmed = command.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }

  const out = new Set<string>();
  for (const seg of lex.segments) {
    if (!isWildcardSafe(seg) && !canBeExactRule(seg)) return [];
    out.add(suggestForSegment(seg));
  }
  return [...out];
}

/**
 * Unquote the leading command word (and subcommand word for known subcommand
 * CLIs) while keeping the rest of the segment verbatim. This aligns matching
 * with `suggestForSegment`, which emits unquoted `token.value` patterns.
 */
function unquoteSegmentHead(segment: string): string {
  const tokens = tokenize(segment);
  const t0 = tokens[0];
  if (t0 === undefined) return segment;

  const t1 = tokens[1];
  const hasSubcommand = t0.value === "gh" || WILDCARD_SUBCOMMANDS.has(t0.value);
  if (hasSubcommand && t1 !== undefined && !t1.value.startsWith("-") && t1.value.length > 0) {
    return `${segment.slice(0, t0.start)}${t0.value} ${t1.value}${segment.slice(t1.end)}`;
  }
  return `${segment.slice(0, t0.start)}${t0.value}${segment.slice(t0.end)}`;
}

function globToRegex(pattern: string): RegExp {
  // Escape regex metacharacters except *, then turn * into .*
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "*") {
      out += ".*";
      continue;
    }
    // escape regex specials
    if (".+?^${}()|[]\\".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out, "s");
}

function matchesSinglePattern(cmd: string, pat: string): boolean {
  if (pat === "*") return true;

  // Special-case trailing " *" (space + wildcard) to enforce word boundary.
  if (pat.endsWith(" *")) {
    const prefix = pat.slice(0, -2);
    if (!prefix.includes("*")) {
      if (cmd === prefix) return true;
      if (cmd.startsWith(prefix + " ")) return true;
      return false;
    }
    // Prefix has wildcards too: build regex where trailing " *" means ($| <anything>)
    const prefixRe = globToRegex(prefix).source; // ^...$
    const prefixBody = prefixRe.slice(1, -1);
    const re = new RegExp(`^${prefixBody}(?:| .*)$`, "s");
    return re.test(cmd);
  }

  // General glob match
  if (pat.includes("*")) {
    return globToRegex(pat).test(cmd);
  }

  // Exact match
  return cmd === pat;
}

export function matchesPattern(command: string, pattern: string): boolean {
  const cmd = normalizeCommandText(command);
  const pat = normalizeCommandText(pattern);

  if (matchesSinglePattern(cmd, pat)) return true;

  const unquotedCmd = unquoteSegmentHead(cmd);
  if (unquotedCmd !== cmd && matchesSinglePattern(unquotedCmd, pat)) return true;

  return false;
}

export function matchesSavedCommand(
  command: string,
  rules: ReadonlyArray<{ action: string; resource: string }>,
  action = "bash",
): boolean {
  const lex = lexCommand(command);
  if (lex.ambiguous || lex.segments.length === 0) return false;

  const applicable = rules.filter((r) => r.action === action);

  // Checked here rather than at save time only, so broad rules saved earlier stop applying too.
  return lex.segments.every((seg) => {
    if (isWildcardSafe(seg)) return applicable.some((rule) => matchesPattern(seg, rule.resource));
    const text = normalizeCommandText(seg);
    return applicable.some((rule) => canBeExactRule(rule.resource) && normalizeCommandText(rule.resource) === text);
  });
}
