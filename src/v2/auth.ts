/**
 * HTTP Basic Auth and single-use WebSocket tickets for the 2.6.6 surface.
 *
 * Policy (docs/v2.6/ARCHITECTURE.md §2.3):
 *  - `OPENCODE_SERVER_PASSWORD` set  → every /api/* request must carry
 *    `Authorization: Basic base64("opencode:" + password)`; failures get the
 *    standard 401 `{"_tag":"UnauthorizedError",...}` body.
 *  - no password configured          → requests pass through unauthenticated
 *    (local smoke tests / OpenChamber 2.0.4 stay compatible); startup logs a
 *    notice (cli.ts, Phase 2).
 *  - WebSocket upgrades either carry valid Basic auth or consume a
 *    single-use ticket scoped to the PTY they connect to. Tickets are minted
 *    by `POST .../connect-token` (which itself requires the
 *    `x-opencode-ticket: 1` marker header — checked by the route, not here).
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TicketStore } from "./types.js";

interface StoredTicket {
  scope: string;
  expiresAt: number;
}

const TICKET_TTL_MS_PER_SEC = 1000;
/** Sweep away expired tickets at most this often (issue/consume trigger it). */
const SWEEP_MIN_INTERVAL_MS = 30_000;

/**
 * Single-use in-memory ticket store. Tickets are random, scope-isolated,
 * expire after ttl, and a consume removes them — a replayed ticket always
 * fails. Expired entries are swept lazily so a long-running server cannot
 * accumulate them.
 */
export class MemoryTicketStore implements TicketStore {
  private tickets = new Map<string, StoredTicket>();
  private lastSweep = 0;

  issue(scope: string, ttlSec: number): string {
    this.sweepIfNeeded(true);
    // Fractional ttls are honoured (tests issue 20 ms tickets); clamp to 10 ms.
    const ttlMs = Math.max(10, Math.round(ttlSec * TICKET_TTL_MS_PER_SEC));
    const ticket = `tkt_${randomBytes(24).toString("hex")}`;    this.tickets.set(ticket, { scope, expiresAt: Date.now() + ttlMs });
    return ticket;
  }

  consume(scope: string, ticket: string): boolean {
    this.sweepIfNeeded(false);
    const stored = this.tickets.get(ticket);
    // Delete before validating: a consumed or foreign-scope ticket must not
    // stay minted for someone else to brute-force with the same scope later.
    this.tickets.delete(ticket);
    return stored !== undefined && stored.scope === scope && stored.expiresAt > Date.now();
  }

  /** Test/diagnostics hook: number of live tickets. */
  get size(): number {
    return this.tickets.size;
  }

  private sweepIfNeeded(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastSweep < SWEEP_MIN_INTERVAL_MS) return;
    this.lastSweep = now;
    for (const [ticket, stored] of this.tickets) {
      if (stored.expiresAt <= now) this.tickets.delete(ticket);
    }
  }
}

export type UpgradeAuthResult = { ok: true } | { ok: false; status: 401 | 403; message: string };

export interface V2Auth {
  /** True when OPENCODE_SERVER_PASSWORD is configured. */
  readonly enabled: boolean;
  readonly tickets: TicketStore;
  /** Verify the `Authorization: Basic opencode:<password>` header. */
  checkBasic(req: IncomingMessage): boolean;
  /** checkBasic + standard 401 body on failure; true when the request may proceed. */
  requireBasic(req: IncomingMessage, res: ServerResponse): boolean;
  /**
   * WebSocket upgrade authorization. Valid Basic auth always passes.
   * Otherwise a `ticket` query parameter (falling back to the
   * `x-opencode-ticket` header) is consumed against `scope` — the pty id —
   * and must still be live. Without a password configured everything passes.
   */
  checkUpgrade(req: IncomingMessage, url: URL, scope: string | undefined): UpgradeAuthResult;
  /** Send the standard 401 body for a rejected HTTP request. */
  sendUnauthorized(res: ServerResponse): void;
}

const UNAUTHORIZED_BODY = JSON.stringify({ _tag: "UnauthorizedError", message: "Authentication required" });

export function createAuth(opts: { password?: string | undefined; tickets?: TicketStore | undefined } = {}): V2Auth {
  const password = opts.password ?? process.env.OPENCODE_SERVER_PASSWORD ?? "";
  const enabled = password !== "";
  const tickets = opts.tickets ?? new MemoryTicketStore();

  function checkBasic(req: IncomingMessage): boolean {
    if (!enabled) return true;
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Basic ")) return false;
    let decoded: string;
    try {
      decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    } catch {
      return false;
    }
    const colon = decoded.indexOf(":");
    if (colon < 0) return false;
    const user = decoded.slice(0, colon);
    const pass = decoded.slice(colon + 1);
    if (user !== "opencode") return false;
    return safeEqual(pass, password);
  }

  function requireBasic(req: IncomingMessage, res: ServerResponse): boolean {
    if (checkBasic(req)) return true;
    sendUnauthorized(res);
    return false;
  }

  function checkUpgrade(req: IncomingMessage, url: URL, scope: string | undefined): UpgradeAuthResult {
    if (!enabled) return { ok: true };
    if (checkBasic(req)) return { ok: true };
    // A ticket is an alternative to Basic auth for WS handshakes (clients
    // cannot easily set custom headers on the browser WS API).
    const ticket = url.searchParams.get("ticket") ?? (req.headers["x-opencode-ticket"] as string | undefined);
    if (ticket === undefined || ticket === null || ticket === "") {
      return { ok: false, status: 401, message: "Authentication required" };
    }
    if (scope === undefined || scope === "") {
      return { ok: false, status: 403, message: "ticket is not valid for this endpoint" };
    }
    if (!tickets.consume(scope, ticket)) {
      return { ok: false, status: 403, message: "invalid, expired or already used ticket" };
    }
    return { ok: true };
  }

  function sendUnauthorized(res: ServerResponse): void {
    res.writeHead(401, {
      "Content-Type": "application/json",
      // Match real opencode: the 401 prompts the client's password prompt.
      "WWW-Authenticate": 'Basic realm="opencode", charset="UTF-8"',
    });
    res.end(UNAUTHORIZED_BODY);
  }

  return { enabled, tickets, checkBasic, requireBasic, checkUpgrade, sendUnauthorized };
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    // Still burn a comparison so timing does not leak the length difference.
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}
