/**
 * The §5.2 Persistent-PTY WebSocket protocol (Track E).
 *
 * `createPtyUpgradeHandler(ctx)` returns a `V2UpgradeHandler` for
 *
 *   GET /api/experimental/persistent-pty/{ptyID}/connect
 *   GET /api/pty/{ptyID}/connect
 *
 * with query `ticket`, `cursor`, `attachment_id`, `role`, `takeover`,
 * `input_protocol`. Strict behaviour:
 *
 *  - Auth before the handshake: a valid Basic auth header always passes;
 *    otherwise a single-use `ticket` is consumed against the ptyID scope
 *    (`ctx.auth.checkUpgrade`). Failures answer plain HTTP 401/403.
 *  - Unknown PTY: the handshake completes (101) and the socket is closed with
 *    close code **4404** / reason "terminal unavailable" (API-CONTRACT §5.2).
 *  - First frames: `attached` (text JSON) → replay **binary** frame(s) of raw
 *    PTY bytes → `replay_complete` (text JSON). Live stdout then streams as
 *    binary frames; control state as text frames
 *    (`resized`/`exited`/`controller_changed`/`title_changed`/
 *    `foreground_process_changed`), plus a `keepalive` text frame every 20 s.
 *  - Client input with `input_protocol=1` (Rune Desktop default): binary
 *    frames ≥ 5 bytes with a big-endian header — `byte[0]` kind (0 = control
 *    /resize only, 1 = input data), `uint16_be cols`, `uint16_be rows`
 *    (both must be > 0 to resize), then the raw stdin bytes when kind=1.
 *    With `input_protocol=0` every frame's payload is written verbatim.
 *  - Malformed frames (too short, zero size on a resize) are ignored, never
 *    crash the connection; disconnects detach the attachment and clear the
 *    keepalive timer.
 *
 * Byte continuity across reconnects: the tap is registered before the replay
 * buffer is read (same synchronous block), then queued events below the
 * replay end offset are dropped — cursor reconnects neither lose nor
 * duplicate bytes.
 */

import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import type { Duplex } from "node:stream";
import { asPtyManager, offsetFromCursor, type PtyAttachmentRole, type PtyTapEvent } from "./pty-manager.js";
import type { V2Context, V2UpgradeHandler } from "./types.js";

/** Default keepalive cadence (§5.2: every 20 seconds). */
const KEEPALIVE_MS_DEFAULT = 20_000;

export function createPtyUpgradeHandler(ctx: V2Context): V2UpgradeHandler {
  const wss = new WebSocketServer({ noServer: true });
  // Test hook: OCDROID_PTY_KEEPALIVE_MS shortens the cadence without
  // changing the protocol default of 20 s.
  const keepaliveMs = (() => {
    const raw = Number(process.env.OCDROID_PTY_KEEPALIVE_MS);
    return Number.isFinite(raw) && raw >= 20 ? raw : KEEPALIVE_MS_DEFAULT;
  })();

  const handler: V2UpgradeHandler = (req, socket, head, url) => {
    const match = /^\/api\/(?:experimental\/persistent-pty|pty)\/([^/]+)\/connect$/.exec(url.pathname);
    if (match === null) return false;
    const ptyID = decodeURIComponent(match[1]!);

    // --- upgrade auth: Basic or single-use ticket scoped to the ptyID ---
    const verdict = ctx.auth.checkUpgrade(req, url, ptyID);
    if (!verdict.ok) {
      rejectUpgrade(socket, verdict.status, verdict.status === 401 ? "UnauthorizedError" : "ForbiddenError", verdict.message);
      return true;
    }

    // --- connection parameters ---
    const cursor = offsetFromCursor(url.searchParams.get("cursor"));
    const attachmentID = url.searchParams.get("attachment_id")?.trim() || `att_${randomUUID()}`;
    const role: PtyAttachmentRole = url.searchParams.get("role") === "observer" ? "observer" : "controller";
    const takeover = url.searchParams.get("takeover") === "true" || url.searchParams.get("takeover") === "1";
    const inputProtocol = url.searchParams.get("input_protocol") === "1" ? 1 : 0;

    wss.handleUpgrade(req, socket, head, (ws) => {
      const manager = asPtyManager(ctx.ptys);
      if (manager === undefined || manager.get(ptyID) === undefined) {
        // Must complete the handshake first, then close with 4404.
        ws.close(4404, "terminal unavailable");
        return;
      }
      const attached = manager.attach(ptyID, attachmentID, role, takeover);
      if (!attached.ok) {
        ws.close(4409, attached.reason === "controller_conflict" ? "controller already attached" : "terminal unavailable");
        return;
      }

      // Register the tap BEFORE reading the replay buffer (same sync block)
      // so live bytes between the two steps are queued, not lost.
      const pending: Array<{ event: PtyTapEvent; replayEnd: number | null }> = [];
      let live = false;
      const tap = manager.tap(ptyID, cursor, (event) => {
        if (live) {
          forward(ws, event);
        } else {
          pending.push({ event, replayEnd: null });
        }
      });
      if (tap === undefined) {
        manager.detach(ptyID, attachmentID);
        ws.close(4404, "terminal unavailable");
        return;
      }

      const replay = manager.readFrom(ptyID, cursor);
      const endOffset = replay?.endOffset ?? cursor;

      const sendText = (payload: Record<string, unknown>): void => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
      };

      // 1. attached
      sendText({
        type: "attached",
        attachmentID,
        inputProtocol,
        info: manager.get(ptyID),
        role,
        generation: attached.generation,
        replay: {
          requestedOffset: cursor,
          availableOffset: replay?.startOffset ?? cursor,
          endOffset,
          truncated: replay?.truncated ?? false,
        },
      });
      // 2. replayed raw bytes (single binary frame)
      if (replay !== undefined && replay.data.length > 0) {
        if (ws.readyState === ws.OPEN) ws.send(replay.data);
      }
      // 3. replay_complete
      sendText({ type: "replay_complete", endOffset });

      // 4. drain queued live events captured during setup — data below the
      // replay end was already replayed, drop it (slice partial overlaps).
      live = true;
      for (const { event } of pending) {
        if (event.kind === "data") {
          if (event.offset + event.data.length <= endOffset) continue;
          if (event.offset < endOffset) {
            forward(ws, { kind: "data", offset: endOffset, data: event.data.subarray(endOffset - event.offset) });
            continue;
          }
        }
        forward(ws, event);
      }

      // 5. keepalive text frame every 20 s (unref'd: never holds the process).
      const keepalive = setInterval(() => {
        sendText({ type: "keepalive" });
      }, keepaliveMs);
      keepalive.unref?.();

      // --- client → server ---
      ws.on("message", (data, isBinary) => {
        const payload = data as Buffer;
        if (!isBinary) {
          if (inputProtocol === 0) manager.write(ptyID, Buffer.from(payload.toString("utf8")));
          return; // protocol 1: control text frames from the client are ignored
        }
        if (inputProtocol === 1) {
          // 5-byte big-endian header: kind(1) cols(2) rows(2)
          if (payload.length < 5) return; // malformed frame — ignored
          const kind = payload[0]!;
          const cols = payload.readUInt16BE(1);
          const rows = payload.readUInt16BE(3);
          if (cols > 0 && rows > 0) manager.resize(ptyID, cols, rows);
          if (kind === 1 && payload.length > 5) manager.write(ptyID, payload.subarray(5));
          return;
        }
        manager.write(ptyID, payload);
      });
      ws.on("close", () => {
        clearInterval(keepalive);
        tap.unsubscribe();
        manager.detach(ptyID, attachmentID);
      });
      ws.on("error", () => {
        // close handler runs next; nothing else to salvage
      });
    });
    return true;
  };

  return handler;
}

// ---------------------------------------------------------------------
// frame plumbing
// ---------------------------------------------------------------------

function forward(ws: WebSocket, event: PtyTapEvent): void {
  if (ws.readyState !== ws.OPEN) return;
  switch (event.kind) {
    case "data":
      ws.send(event.data);
      return;
    case "resized":
      ws.send(
        JSON.stringify({
          type: "resized",
          cols: event.cols,
          rows: event.rows,
          generation: event.generation,
          checkpoint: event.checkpoint,
        }),
      );
      return;
    case "exited":
      ws.send(
        JSON.stringify({
          type: "exited",
          exit_code: event.exitCode,
          signal: event.signal,
          final_offset: event.finalOffset,
          exited_at: event.exitedAt,
        }),
      );
      return;
    case "controller_changed":
      ws.send(JSON.stringify({ type: "controller_changed", attachment_id: event.attachmentID, generation: event.generation }));
      return;
    case "title_changed":
      ws.send(JSON.stringify({ type: "title_changed", title: event.title }));
      return;
    case "foreground_process_changed":
      ws.send(JSON.stringify({ type: "foreground_process_changed", process: event.process }));
      return;
  }
}

/** Answer a rejected upgrade with a plain HTTP error and drop the socket. */
function rejectUpgrade(socket: Duplex, status: 401 | 403, tag: string, message: string): void {
  const body = JSON.stringify({ _tag: tag, message });
  const text =
    `HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : "Forbidden"}\r\n` +
    "Connection: close\r\n" +
    "Content-Type: application/json\r\n" +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    "\r\n" +
    body;
  if (socket.writable) {
    socket.end(text);
  } else {
    socket.destroy();
  }
}
