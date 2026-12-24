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

/**
 * Split a raw command line on unquoted shell control operators.
 * Tracks single quotes, double quotes, and backslash escapes.
 * Flags command/process substitutions, subshell parens, and heredocs as ambiguous.
 */
function lexSplit(command: string): LexResult {
  const segments: string[] = [];
  let cur = "";
  let i = 0;
  let mode: "normal" | "single" | "double" = "normal";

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
      cur += ch;
      if (ch === '"') mode = "normal";
      i++;
      continue;
    }

    // normal mode
    if (ch === "\\") {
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
    if (ch === "#" && (cur.length === 0 || isSpace(cur[cur.length - 1] as string))) {
      while (i < command.length && command[i] !== "\n") i++;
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

export function splitShellCommands(command: string): ShellSplitResult {
  // Normalize \r\n to \n for splitting, but keep scanning logic simple.
  const normalized = command.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lex = lexSplit(normalized);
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

const SUBCOMMAND_CLIS = new Set([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "cargo",
  "docker",
  "kubectl",
  "gh",
  "dotnet",
  "python",
  "py",
  "uv",
  "pip",
  "wpm",
  "niu",
]);

function suggestForSegment(segment: string): string {
  const tokens = tokenize(segment);
  if (tokens.length === 0) return segment.trim();
  const t0 = (tokens[0] as Token).value;
  if (t0.length === 0) return segment.trim();

  if (SUBCOMMAND_CLIS.has(t0)) {
    // Only treat the immediate next token as a subcommand when it is not a flag;
    // skipping flags like `-C` would falsely grab option values (e.g. `git -C /repo status` -> `git /repo *`).
    const t1 = tokens[1];
    if (t1 !== undefined && !t1.value.startsWith("-") && t1.value.length > 0) {
      return `${t0} ${t1.value} *`;
    }
    if (tokens.length === 1) return t0;
    return `${t0} *`;
  }

  if (tokens.length === 1) return t0;
  return `${t0} *`;
}

export function suggestSavePatterns(command: string): string[] {
  const split = splitShellCommands(command);
  if (split.ambiguous || split.commands.length === 0) {
    const trimmed = command.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const seg of split.commands) {
    const pat = suggestForSegment(seg);
    if (pat.length === 0) continue;
    if (!seen.has(pat)) {
      seen.add(pat);
      out.push(pat);
    }
  }
  return out;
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
  if (SUBCOMMAND_CLIS.has(t0.value) && t1 !== undefined && !t1.value.startsWith("-") && t1.value.length > 0) {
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
  const split = splitShellCommands(command);
  if (split.ambiguous || split.commands.length === 0) return false;

  const applicable = rules.filter((r) => r.action === action);

  for (const seg of split.commands) {
    let matched = false;
    for (const rule of applicable) {
      if (matchesPattern(seg, rule.resource)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }

  return true;
}
