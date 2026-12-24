/**
 * Persistent PTY process pool on top of node-pty (Track E).
 *
 * Owns every long-lived pseudo terminal of the 2.6.6 surface:
 *
 *  - `^pty` IDs indexed by `sessionID` (`/api/experimental/session/:id/terminal*`)
 *    and by id (`/api/experimental/persistent-pty/*`, `/api/pty/*`).
 *  - A 2 MiB ring buffer of the raw stdout byte stream with **global monotonic
 *    offsets** (`output: { head, tail }`): `head` is the global offset of the
 *    oldest retained byte, `tail` the offset the next write will get. Clients
 *    reconnect with `cursor = <tail they last saw>` and never lose bytes.
 *  - `snapshot()` / `readLines()` / `resize()` / `rename()` / `kill()` /
 *    `shutdownAll()` per the Phase 0 `PtyManagerLike` interface, plus the
 *    byte-offset plumbing (`readFrom`, `tap`, `write`, `attach`, `detach`)
 *    pty-ws.ts needs for the §5.2 WebSocket protocol.
 *  - Attachment roles (`controller` / `observer`): at most one controller per
 *    PTY; a second controller must either be rejected or take over
 *    (`takeover=true` demotes the old one and bumps `generation`).
 *  - Lifecycle broadcasts through `ctx.emitV2Event`: `persistent-pty.added /
 *    updated / removed` and `pty.created / updated / exited / deleted`
 *    (docs/v2.6/SSE-EVENTS.md §2.5 — non-durable, validated against the
 *    OpenAPI V2Event anyOf by the contract tests).
 */

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { spawn as ptySpawn, type IPty } from "node-pty";
import {
  genV2Id,
  type PtyManagerLike,
  type V2Context,
  type V2Envelope,
  type V2PersistentPtyInfo,
  type V2PtyCreateInput,
  type V2PtyInfo,
  type V2PtyReadResult,
  type V2PtySnapshot,
  type V2PtyUpdateInput,
} from "./types.js";

/** Ring capacity: 2 MiB of raw PTY stdout bytes per terminal. */
const DEFAULT_RING_CAPACITY = 2 * 1024 * 1024;

/** Default terminal geometry (matches real opencode). */
export const DEFAULT_PTY_SIZE = { cols: 80, rows: 24 };

export type PtyAttachmentRole = "controller" | "observer";

export type PtyTapEvent =
  | { kind: "data"; offset: number; data: Buffer }
  | { kind: "resized"; cols: number; rows: number; generation: number; checkpoint: string }
  | { kind: "exited"; exitCode: number; signal: number | null; finalOffset: number; exitedAt: number }
  | { kind: "controller_changed"; attachmentID: string; generation: number }
  | { kind: "title_changed"; title: string }
  | { kind: "foreground_process_changed"; process: string };

export type PtyTapHandler = (event: PtyTapEvent) => void;

export interface PtyTapHandle {
  /** Stop delivering events; the manager drops the handler. */
  unsubscribe(): void;
}

export interface PtyReplay {
  /** Raw bytes covering `[startOffset, endOffset)` (clipped to the ring). */
  data: Buffer;
  /** Global offset of `data[0]` (≥ the requested cursor). */
  startOffset: number;
  /** Global offset just past the last buffered byte at read time. */
  endOffset: number;
  /** True when the requested cursor precedes the ring's retention head. */
  truncated: boolean;
}

export type PtyAttachResult =
  | { ok: true; generation: number }
  | { ok: false; reason: "not_found" | "controller_conflict" };

interface PtyAttachment {
  id: string;
  role: PtyAttachmentRole;
}

interface PtyTap {
  fromOffset: number;
  handler: PtyTapHandler;
}

interface PtyRecord {
  id: string;
  sessionID: string;
  title: string;
  userTitle: string | null;
  command: string;
  args: string[];
  cwd: string;
  proc: IPty;
  pid: number;
  size: { cols: number; rows: number };
  status: "running" | "exited";
  exitCode?: number;
  exitSignal?: number | null;
  exitedAt?: number;
  buffer: RingBuffer;
  generation: number;
  attachments: Map<string, PtyAttachment>;
  taps: Set<PtyTap>;
  /** Monotonic activity stamp used to pick the "most recent" terminal. */
  lastActivityAt: number;
  removed: boolean;
  exitPromise: Promise<void>;
  resolveExit?: (() => void) | undefined;
  foreground: { value: string | null; at: number };
}

// ---------------------------------------------------------------------
// Ring buffer
// ---------------------------------------------------------------------

/**
 * Fixed-capacity byte ring with global monotonic offsets. `head`/`tail` are
 * absolute offsets into the terminal's lifetime output stream — they never
 * reset, so cursor-based reconnects survive truncation of old bytes.
 */
class RingBuffer {
  readonly capacity: number;
  private buf: Buffer;
  /** Index in `buf` holding global offset `head`. */
  private start = 0;
  head = 0;
  tail = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.buf = Buffer.allocUnsafe(capacity);
  }

  /** Append bytes; returns the global offset the chunk starts at. */
  append(chunk: Buffer): number {
    const startOffset = this.tail;
    let written = 0;
    while (written < chunk.length) {
      const used = this.tail - this.head;
      const pos = (this.start + used) % this.capacity;
      const n = Math.min(this.capacity - pos, chunk.length - written);
      chunk.copy(this.buf, pos, written, written + n);
      written += n;
      this.tail += n;
      if (this.tail - this.head > this.capacity) {
        const overflow = this.tail - this.head - this.capacity;
        this.head += overflow;
        this.start = (this.start + overflow) % this.capacity;
      }
    }
    return startOffset;
  }

  /** Bytes covering `[from, tail)`; clamps `from` down to the retention head. */
  read(from: number): { data: Buffer; startOffset: number; truncated: boolean } {
    const startOffset = Math.max(from, this.head);
    const end = this.tail;
    if (startOffset >= end) return { data: Buffer.alloc(0), startOffset, truncated: from < this.head };
    const length = end - startOffset;
    const out = Buffer.allocUnsafe(length);
    let base = (this.start + (startOffset - this.head)) % this.capacity;
    for (let written = 0; written < length; ) {
      const contiguous = Math.min(this.capacity - base, length - written);
      this.buf.copy(out, written, base, base + contiguous);
      written += contiguous;
      base = (base + contiguous) % this.capacity;
    }
    return { data: out, startOffset, truncated: from < this.head };
  }

  /** The whole retained stream as text (lossy at a multibyte chunk edge). */
  text(): string {
    return this.read(this.head).data.toString("utf8");
  }

  /** Trailing text trimmed to the last `lines` display lines. */
  tailLines(lines: number): string {
    const text = this.text();
    if (lines <= 0) return "";
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const parts = normalized.split("\n");
    return parts.slice(Math.max(0, parts.length - lines)).join("\n");
  }
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

/** `PersistentPty.Snapshot` cursor approximation from the raw stream text. */
function cursorOf(text: string): { x: number; y: number } {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = normalized.split("\n");
  const y = Math.max(0, parts.length - 1);
  const x = parts[y]?.length ?? 0;
  return { x, y };
}

/** Checkpoint token: base64 of the current global tail offset. */
export function checkpointOf(offset: number): string {
  return Buffer.from(String(offset), "utf8").toString("base64");
}

/** Decode a checkpoint/cursor token back to an offset (defaults to 0). */
export function offsetFromCursor(raw: string | null | undefined): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  // Legacy clients may send the base64 checkpoint token itself.
  try {
    const decoded = Buffer.from(raw, "base64").toString("utf8");
    const m = Number(decoded);
    if (Number.isFinite(m) && m >= 0) return Math.floor(m);
  } catch {
    // fall through
  }
  return 0;
}

const FOREGROUND_TTL_MS = 1000;

/** Shell used when the client does not name one. */
function defaultShell(): string {
  if (process.platform === "win32") return process.env.ComSpec || "cmd.exe";
  return process.env.SHELL || "/bin/bash";
}

/** node-pty needs string env values; drop undefined/empty leftovers. */
function cleanEnv(source: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/**
 * Windows has no signals: node-pty only terminates the shell, so ConPTY
 * children (a running command, a nested shell) would outlive the terminal.
 */
function killWindowsTree(pid: number): void {
  if (!Number.isFinite(pid) || pid <= 0) return;
  spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
}

/** Best-effort foreground process name of the PTY's process group (Linux). */
function foregroundProcessOf(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    const shellStat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const pgrp = statField(shellStat, "pgrp");
    if (pgrp === undefined) return null;
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const candidate = Number(entry);
      if (candidate === pid) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        if (statField(stat, "pgrp") !== pgrp) continue;
        const open = stat.indexOf("(");
        const close = stat.lastIndexOf(")");
        if (open >= 0 && close > open) return stat.slice(open + 1, close);
      } catch {
        // vanished mid-scan — ignore
      }
    }
  } catch {
    // no /proc or process gone
  }
  return null;
}

/** Extract a field from `/proc/<pid>/stat` (`comm` may contain spaces). */
function statField(stat: string, field: "ppid" | "pgrp"): number | undefined {
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // rest[0]=state(3) rest[1]=ppid(4) rest[2]=pgrp(5)
  const idx = field === "ppid" ? 1 : 2;
  const value = Number(rest[idx]);
  return Number.isFinite(value) ? value : undefined;
}

// ---------------------------------------------------------------------
// The manager
// ---------------------------------------------------------------------

export class PtyManager implements PtyManagerLike {
  private records = new Map<string, PtyRecord>();
  private bySession = new Map<string, Set<string>>();
  private capacity: number;

  constructor(
    private ctx: V2Context,
    opts: { capacity?: number } = {},
  ) {
    this.capacity = opts.capacity ?? DEFAULT_RING_CAPACITY;
  }

  // -- lifecycle ------------------------------------------------------

  create(input: V2PtyCreateInput): V2PersistentPtyInfo {
    const id = genV2Id("pty");
    const cwd = input.cwd ?? this.ctx.defaultDirectory;
    const command = input.command || defaultShell();
    const args = input.args;
    const size = sanitizeSize(input.size) ?? { ...DEFAULT_PTY_SIZE };
    const env = cleanEnv({
      ...process.env,
      ...input.env,
      TERM: input.env.TERM ?? "xterm-256color",
    });

    let proc: IPty;
    try {
      proc = ptySpawn(command, args, {
        name: "xterm-256color",
        cols: size.cols,
        rows: size.rows,
        cwd,
        env,
        encoding: null, // raw bytes — the ring buffer stores the exact stream
      });
    } catch (err) {
      throw new PtySpawnError(`failed to spawn ${command}: ${err instanceof Error ? err.message : String(err)}`);
    }

    let resolveExit: (() => void) | undefined;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const rec: PtyRecord = {
      id,
      sessionID: input.sessionID,
      title: input.title,
      userTitle: null,
      command,
      args,
      cwd,
      proc,
      pid: proc.pid,
      size,
      status: "running",
      buffer: new RingBuffer(this.capacity),
      generation: 1,
      attachments: new Map(),
      taps: new Set(),
      lastActivityAt: Date.now(),
      removed: false,
      exitPromise,
      resolveExit,
      foreground: { value: null, at: 0 },
    };
    exitPromise.catch(() => undefined);

    proc.onData((raw: string | Buffer) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
      if (chunk.length === 0) return;
      const offset = rec.buffer.append(chunk);
      rec.lastActivityAt = Date.now();
      this.fireTap(rec, { kind: "data", offset, data: chunk });
    });
    proc.onExit((e) => this.handleExit(rec, e.exitCode, e.signal ?? null));

    this.records.set(id, rec);
    const sessionSet = this.bySession.get(input.sessionID) ?? new Set<string>();
    sessionSet.add(id);
    this.bySession.set(input.sessionID, sessionSet);

    const info = this.info(rec);
    this.emit(rec, "persistent-pty.added", { sessionID: rec.sessionID, terminal: info });
    this.emit(rec, "pty.created", { info: this.plainInfo(rec) });
    return info;
  }

  listForSession(sessionID: string): V2PersistentPtyInfo[] {
    const ids = [...(this.bySession.get(sessionID) ?? [])];
    const records = ids
      .map((id) => this.records.get(id))
      .filter((r): r is PtyRecord => r !== undefined)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return records.map((r) => this.info(r));
  }

  get(ptyID: string): V2PersistentPtyInfo | undefined {
    const rec = this.records.get(ptyID);
    return rec === undefined ? undefined : this.info(rec);
  }

  /** All PTYs (running first, then exited), for `GET /api/pty`. */
  listAll(): V2PtyInfo[] {
    return [...this.records.values()]
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .map((r) => this.plainInfo(r));
  }

  /** Plain `Pty` object (`/api/pty/*` wire shape, no persistent extras). */
  getPlain(ptyID: string): V2PtyInfo | undefined {
    const rec = this.records.get(ptyID);
    return rec === undefined ? undefined : this.plainInfo(rec);
  }

  update(ptyID: string, input: V2PtyUpdateInput): V2PersistentPtyInfo | undefined {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return undefined;
    if (input.size !== undefined) this.resizeRecord(rec, input.size.cols, input.size.rows);
    if (input.title !== undefined) this.renameRecord(rec, input.title);
    return this.info(rec);
  }

  /** Set (`title`) or clear (`null`) the user-facing title. */
  rename(ptyID: string, title: string | null): V2PersistentPtyInfo | undefined {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return undefined;
    this.renameRecord(rec, title);
    return this.info(rec);
  }

  /**
   * Set the base title directly (plain `/api/pty` PUT, which has no
   * `userTitle` distinction). Does not touch `userTitle`.
   */
  setTitle(ptyID: string, title: string): V2PersistentPtyInfo | undefined {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return undefined;
    rec.title = String(title);
    this.fireTap(rec, { kind: "title_changed", title: rec.title });
    if (!rec.removed) {
      this.emit(rec, "persistent-pty.updated", { sessionID: rec.sessionID, terminal: this.info(rec) });
      this.emit(rec, "pty.updated", { info: this.plainInfo(rec) });
    }
    return this.info(rec);
  }

  /** Resize the PTY (also bumped by the WS control frames of §5.2). */
  resize(ptyID: string, cols: number, rows: number): V2PersistentPtyInfo | undefined {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return undefined;
    this.resizeRecord(rec, cols, rows);
    return this.info(rec);
  }

  /** Kill the process (graceful SIGHUP, then removal) and drop the record. */
  async kill(ptyID: string): Promise<void> {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return;
    if (rec.status === "running") {
      try {
        rec.proc.kill(); // SIGHUP on POSIX; on Windows closes ConPTY and reaps console processes
      } catch {
        // already dead
      }
      await Promise.race([rec.exitPromise, delay(2000)]);
      if (rec.status === "running") {
        // Last resort: on Windows force-kill the whole tree (no signals there).
        if (process.platform === "win32") killWindowsTree(rec.pid);
        try {
          rec.proc.kill(process.platform === "win32" ? undefined : "SIGKILL");
        } catch {
          // ignore
        }
        await Promise.race([rec.exitPromise, delay(500)]);
      }
    }
    this.dropRecord(rec);
  }

  snapshot(ptyID: string): V2PtySnapshot | undefined {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return undefined;
    const text = rec.buffer.text();
    return {
      info: this.info(rec),
      text,
      checkpoint: checkpointOf(rec.buffer.tail),
      cursor: cursorOf(text),
    };
  }

  readLines(sessionID: string, lines: number): V2PtyReadResult | null {
    const ids = [...(this.bySession.get(sessionID) ?? [])];
    const mostRecent = ids
      .map((id) => this.records.get(id))
      .filter((r): r is PtyRecord => r !== undefined)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
    if (mostRecent === undefined) return null;
    const text = mostRecent.buffer.tailLines(lines);
    return { text, cursor: cursorOf(text), partial: mostRecent.status === "running" };
  }

  async shutdownAll(): Promise<void> {
    const all = [...this.records.values()];
    await Promise.all(all.map((rec) => this.kill(rec.id)));
  }

  // -- byte-offset plumbing (pty-ws) -----------------------------------

  /**
   * Replay raw stdout bytes covering `[from, tail)`. Older bytes beyond the
   * ring are truncated (`truncated: true`) — the client is told via the
   * `attached` frame's `replay.truncated` flag.
   */
  readFrom(ptyID: string, from: number): PtyReplay | undefined {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return undefined;
    const { data, startOffset, truncated } = rec.buffer.read(from);
    return { data, startOffset, endOffset: rec.buffer.tail, truncated };
  }

  /**
   * Subscribe to live PTY events with an offset floor: `data` events at or
   * below `fromOffset` are clipped/dropped per tap, so a reconnect registers
   * its tap at the replay start and never misses or duplicates a byte.
   * Registration + the `readFrom` call must happen in the same synchronous
   * block (they are both non-async).
   */
  tap(ptyID: string, fromOffset: number, handler: PtyTapHandler): PtyTapHandle | undefined {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return undefined;
    const entry: PtyTap = { fromOffset: Math.max(0, fromOffset), handler };
    rec.taps.add(entry);
    return {
      unsubscribe: () => {
        rec.taps.delete(entry);
      },
    };
  }

  /** Write raw bytes to the PTY stdin. */
  write(ptyID: string, data: Buffer): boolean {
    const rec = this.records.get(ptyID);
    if (rec === undefined || rec.status !== "running") return false;
    try {
      rec.proc.write(data);
      rec.lastActivityAt = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  // -- attachments ------------------------------------------------------

  /**
   * Register a WebSocket attachment. Only one `controller` may exist: a
   * second one is rejected unless `takeover` demotes the incumbent (which
   * bumps `generation` and emits `controller_changed`).
   */
  attach(ptyID: string, attachmentID: string, role: PtyAttachmentRole, takeover: boolean): PtyAttachResult {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return { ok: false, reason: "not_found" };
    let controller: PtyAttachment | undefined;
    for (const att of rec.attachments.values()) {
      if (att.role === "controller") controller = att;
    }
    if (role === "controller" && controller !== undefined && controller.id !== attachmentID && !takeover) {
      return { ok: false, reason: "controller_conflict" };
    }
    rec.attachments.set(attachmentID, { id: attachmentID, role });
    if (role === "controller" && controller !== undefined && controller.id !== attachmentID) {
      rec.attachments.set(controller.id, { id: controller.id, role: "observer" });
      rec.generation += 1;
      this.fireTap(rec, { kind: "controller_changed", attachmentID, generation: rec.generation });
      this.emit(rec, "persistent-pty.updated", { sessionID: rec.sessionID, terminal: this.info(rec) });
    }
    return { ok: true, generation: rec.generation };
  }

  detach(ptyID: string, attachmentID: string): void {
    const rec = this.records.get(ptyID);
    rec?.attachments.delete(attachmentID);
  }

  attachmentsOf(ptyID: string): Array<{ id: string; role: PtyAttachmentRole }> {
    const rec = this.records.get(ptyID);
    if (rec === undefined) return [];
    return [...rec.attachments.values()].map((a) => ({ id: a.id, role: a.role }));
  }

  // -- internals ---------------------------------------------------------

  private handleExit(rec: PtyRecord, exitCode: number, signal: number | null): void {
    rec.status = "exited";
    rec.exitCode = Math.max(0, Math.floor(exitCode));
    rec.exitSignal = signal;
    rec.exitedAt = Date.now();
    rec.resolveExit?.();
    if (!rec.removed) {
      this.emit(rec, "pty.exited", { id: rec.id, exitCode: rec.exitCode });
      this.emit(rec, "persistent-pty.updated", { sessionID: rec.sessionID, terminal: this.info(rec) });
    }
    this.fireTap(rec, {
      kind: "exited",
      exitCode: rec.exitCode,
      signal,
      finalOffset: rec.buffer.tail,
      exitedAt: rec.exitedAt,
    });
  }

  private resizeRecord(rec: PtyRecord, cols: number, rows: number): void {
    const size = sanitizeSize({ cols, rows });
    if (size === undefined || (size.cols === rec.size.cols && size.rows === rec.size.rows)) return;
    rec.size = size;
    if (rec.status === "running") {
      try {
        rec.proc.resize(size.cols, size.rows);
      } catch {
        // process may have exited mid-resize
      }
    }
    rec.generation += 1;
    this.fireTap(rec, {
      kind: "resized",
      cols: size.cols,
      rows: size.rows,
      generation: rec.generation,
      checkpoint: checkpointOf(rec.buffer.tail),
    });
    if (!rec.removed) {
      this.emit(rec, "persistent-pty.updated", { sessionID: rec.sessionID, terminal: this.info(rec) });
      this.emit(rec, "pty.updated", { info: this.plainInfo(rec) });
    }
  }

  private renameRecord(rec: PtyRecord, title: string | null): void {
    rec.userTitle = title === null ? null : String(title);
    this.fireTap(rec, { kind: "title_changed", title: rec.userTitle ?? rec.title });
    if (!rec.removed) {
      this.emit(rec, "persistent-pty.updated", { sessionID: rec.sessionID, terminal: this.info(rec) });
      this.emit(rec, "pty.updated", { info: this.plainInfo(rec) });
    }
  }

  private dropRecord(rec: PtyRecord): void {
    rec.removed = true;
    this.records.delete(rec.id);
    this.bySession.get(rec.sessionID)?.delete(rec.id);
    if (this.bySession.get(rec.sessionID)?.size === 0) this.bySession.delete(rec.sessionID);
    this.fireTap(rec, {
      kind: "exited",
      exitCode: rec.exitCode ?? 0,
      signal: rec.exitSignal ?? null,
      finalOffset: rec.buffer.tail,
      exitedAt: rec.exitedAt ?? Date.now(),
    });
    rec.taps.clear();
    this.emit(rec, "persistent-pty.removed", { sessionID: rec.sessionID, ptyID: rec.id });
    this.emit(rec, "pty.deleted", { id: rec.id });
  }

  private fireTap(rec: PtyRecord, event: PtyTapEvent): void {
    for (const tap of rec.taps) {
      let deliver: PtyTapEvent = event;
      if (event.kind === "data") {
        const end = event.offset + event.data.length;
        if (end <= tap.fromOffset) continue;
        if (event.offset < tap.fromOffset) {
          deliver = { kind: "data", offset: tap.fromOffset, data: event.data.subarray(tap.fromOffset - event.offset) };
        }
      }
      try {
        tap.handler(deliver);
      } catch {
        // a broken tap must not disturb the others
      }
    }
  }

  /** Wire shape `PersistentPty.Info` (12 required fields, no extras). */
  private info(rec: PtyRecord): V2PersistentPtyInfo {
    const base: V2PersistentPtyInfo = {
      id: rec.id,
      title: rec.title,
      command: rec.command,
      args: [...rec.args],
      cwd: rec.cwd,
      status: rec.status,
      pid: rec.pid,
      sessionID: rec.sessionID,
      userTitle: rec.userTitle,
      foregroundProcess: this.foreground(rec),
      size: { ...rec.size },
      output: { head: rec.buffer.head, tail: rec.buffer.tail },
    };
    if (rec.status === "exited" && rec.exitCode !== undefined) base.exitCode = rec.exitCode;
    return base;
  }

  /** Wire shape `Pty` (the plain, non-persistent object). */
  private plainInfo(rec: PtyRecord): V2PtyInfo {
    const base: V2PtyInfo = {
      id: rec.id,
      title: rec.title,
      command: rec.command,
      args: [...rec.args],
      cwd: rec.cwd,
      status: rec.status,
      pid: rec.pid,
    };
    if (rec.status === "exited" && rec.exitCode !== undefined) base.exitCode = rec.exitCode;
    return base;
  }

  private foreground(rec: PtyRecord): string | null {
    const now = Date.now();
    if (rec.status !== "running") return null;
    if (now - rec.foreground.at < FOREGROUND_TTL_MS) return rec.foreground.value;
    rec.foreground = { value: foregroundProcessOf(rec.pid), at: now };
    return rec.foreground.value;
  }

  private emit(rec: PtyRecord, type: V2Envelope["type"], data: Record<string, unknown>): void {
    const envelope: V2Envelope = {
      id: genV2Id("evt"),
      created: Date.now(),
      type,
      location: { directory: rec.cwd },
      data,
    };
    this.ctx.emitV2Event(rec.cwd, envelope);
  }
}

// ---------------------------------------------------------------------
// Errors / helpers
// ---------------------------------------------------------------------

/** Thrown by `create` when node-pty cannot spawn (route maps it to 503). */
export class PtySpawnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PtySpawnError";
  }
}

/** Downcast the Phase 0 seam to the concrete manager (Track E owns both). */
export function asPtyManager(ptys: unknown): PtyManager | undefined {
  return ptys instanceof PtyManager ? ptys : undefined;
}

function sanitizeSize(size: { cols: number; rows: number } | undefined): { cols: number; rows: number } | undefined {
  if (size === undefined) return undefined;
  const cols = Math.floor(Number(size.cols));
  const rows = Math.floor(Number(size.rows));
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return undefined;
  if (cols > 1000 || rows > 1000) return { cols: Math.min(cols, 1000), rows: Math.min(rows, 1000) };
  return { cols, rows };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}
