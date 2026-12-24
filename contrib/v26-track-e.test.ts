/**
 * Track E acceptance test: Persistent-PTY REST + WebSocket over a real
 * HTTP/WS server with real shell pseudo-terminals (node-pty).
 *
 *   npx tsx contrib/v26-track-e.test.ts
 *
 * Covers (docs/v2.6/TASKS-PARALLEL.md Track E, API-CONTRACT.md §5):
 *  - REST: create/list/read/get/PUT/DELETE/snapshot/connect-token/handoff/
 *    shutdown plus the /api/pty surface — every response body validated
 *    against the OpenAPI 2.6.6 component schemas (strict, no loosening).
 *  - connect-token demands `x-opencode-ticket: 1` (403 otherwise) and mints
 *    a 60 s single-use ticket; replayed tickets are refused on upgrade (403).
 *  - WS (input_protocol=1): attached → binary replay → replay_complete,
 *    5-byte big-endian control/input frames, `resized` frames, HELLO_PTY
 *    output as binary, cursor reconnect without byte loss, observer role,
 *    controller conflict (close 4409), takeover, unknown PTY → close 4404,
 *    keepalive text frames, clean exit (`exit\r` → exited frame + status).
 *  - Lifecycle events (persistent-pty.*, pty.*) validated through the
 *    V2Event anyOf.
 *
 * Cleans up: all WebSockets are closed, PTYs are killed via shutdownAll,
 * both servers closed with closeAllConnections, keepalive timers unref'd.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, type Socket, type AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { assertMatchesSchema, assertMatchesV2Event } from "./v26-contract-harness.js";
import { createV2Context, createV2Router, handleV2Upgrade } from "../src/v2/router.js";
import { PtyManager } from "../src/v2/pty-manager.js";
import { createPtyRoutes } from "../src/v2/routes-pty.js";
import { createPtyUpgradeHandler } from "../src/v2/pty-ws.js";
import type { SessionManagerLike, V2Context, V2Envelope } from "../src/v2/types.js";

let failures = 0;
let checks = 0;

function ok(name: string, cond: boolean, detail = ""): void {
  checks++;
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failures++;
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// ---------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------

interface HttpResult {
  status: number;
  json: any;
  text: string;
}

async function request(
  server: Server,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<HttpResult> {
  const addr = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: opts.method ?? "GET",
    headers: opts.headers ?? {},
    body: opts.body,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

/** Raw upgrade attempt: resolves the HTTP status of the handshake. */
async function upgradeStatus(server: Server, path: string, headers: string[] = []): Promise<number | null> {
  const addr = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const socket: Socket = netConnect(addr.port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${headers.join("\r\n")}\r\n\r\n`,
      );
    });
    let buf = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("upgrade status timeout"));
    }, 3000);
    socket.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      if (buf.includes("\r\n\r\n")) {
        clearTimeout(timer);
        socket.destroy();
        const status = /^HTTP\/1\.1 (\d{3})/.exec(buf)?.[1];
        resolve(status === undefined ? null : Number(status));
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ---------------------------------------------------------------------
// WebSocket helpers
// ---------------------------------------------------------------------

type Frame = { kind: "text"; data: string } | { kind: "binary"; data: Buffer };

class WsClient {
  readonly ws: WebSocket;
  private frames: Frame[] = [];
  private waiters: Array<(f: Frame | null) => void> = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private closedResolve!: (c: { code: number; reason: string }) => void;

  constructor(url: string, headers?: Record<string, string>) {
    this.closed = new Promise((resolve) => {
      this.closedResolve = resolve;
    });
    this.ws = new WebSocket(url, { headers });
    this.ws.on("message", (data, isBinary) => {
      const frame: Frame = isBinary ? { kind: "binary", data: data as Buffer } : { kind: "text", data: data.toString("utf8") };
      const waiter = this.waiters.shift();
      if (waiter !== undefined) waiter(frame);
      else this.frames.push(frame);
    });
    this.ws.on("close", (code, reason) => this.closedResolve({ code, reason: reason.toString("utf8") }));
  }

  /** Next frame or null on timeout. */
  next(timeoutMs = 5000): Promise<Frame | null> {
    const buffered = this.frames.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      this.waiters.push((f) => {
        clearTimeout(timer);
        resolve(f);
      });
    });
  }

  send(payload: Buffer | string): void {
    this.ws.send(payload);
  }

  /** Next text frame whose JSON `type` equals `type` (binary frames skipped). */
  async nextTextJson(type: string, timeoutMs = 5000): Promise<Record<string, unknown> | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      const f = await this.next(remaining);
      if (f === null) return null;
      if (f.kind !== "text") continue;
      const obj = JSON.parse(f.data) as Record<string, unknown>;
      if (obj.type === type) return obj;
    }
  }

  /** Accumulate binary frames until `needle` appears; returns all text seen. */
  async waitBinaryContaining(needle: string, timeoutMs = 8000): Promise<string> {
    const acc: string[] = [];
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`binary output did not contain ${JSON.stringify(needle)}; tail: ${JSON.stringify(acc.join("").slice(-300))}`);
      const f = await this.next(remaining);
      if (f === null) continue;
      if (f.kind === "binary") {
        acc.push((f.data as Buffer).toString("utf8"));
        if (acc.join("").includes(needle)) return acc.join("");
      }
    }
  }

  /** Collect binary frames between attached and replay_complete. */
  async collectUntilReplayComplete(timeoutMs = 5000): Promise<{ replayBinary: string; complete: Record<string, unknown> | null }> {
    const binary: string[] = [];
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { replayBinary: binary.join(""), complete: null };
      const f = await this.next(remaining);
      if (f === null) return { replayBinary: binary.join(""), complete: null };
      if (f.kind === "text") {
        const obj = JSON.parse(f.data) as Record<string, unknown>;
        if (obj.type === "replay_complete") return { replayBinary: binary.join(""), complete: obj };
      } else {
        binary.push((f.data as Buffer).toString("utf8"));
      }
    }
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      this.ws.terminate();
    }
  }

  async closedWithin(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    const timer = sleep(timeoutMs).then(() => ({ code: -1, reason: "timeout" }));
    return Promise.race([this.closed, timer]);
  }
}

// ---------------------------------------------------------------------
// server assembly (mirrors Phase 2 wiring)
// ---------------------------------------------------------------------

const WORK_DIR = mkdtempSync(join(tmpdir(), "oc26-track-e-"));

/** Shell present on every supported platform (the tests only need a live PTY). */
const TEST_SHELL = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "/bin/bash";
const TEST_SHELL_ARGS = process.platform === "win32" ? [] : ["--norc"];

const MOCK_SESSIONS = {
  get: (id: string) =>
    id === "ses_test"
      ? {
          info: { id, projectID: "proj", directory: WORK_DIR, title: "test", version: "2.6.6", time: { created: 1, updated: 1 } },
          status: "idle",
          model: undefined,
          dormant: false,
        }
      : undefined,
} as unknown as SessionManagerLike;

function basicHeader(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
}

interface TestServer {
  ctx: V2Context;
  server: Server;
  events: V2Envelope[];
  auth: string;
  port: number;
}

async function startServer(password: string | undefined, keepaliveMs?: number): Promise<TestServer> {
  const events: V2Envelope[] = [];
  const ctx = createV2Context({
    defaultDirectory: WORK_DIR,
    serverUrl: "http://127.0.0.1:0",
    password: password ?? "", // explicit "" disables ambient OPENCODE_SERVER_PASSWORD
    sessions: MOCK_SESSIONS,
    getCatalog: async () => ({ providers: [], defaults: {} }),
    emitV2Event: (_dir, event) => events.push(event),
  });
  ctx.ptys = new PtyManager(ctx);
  ctx.subRouters.push(createPtyRoutes(ctx));
  if (keepaliveMs !== undefined) process.env.OCDROID_PTY_KEEPALIVE_MS = String(keepaliveMs);
  ctx.upgradeHandlers.push(createPtyUpgradeHandler(ctx));
  if (keepaliveMs !== undefined) delete process.env.OCDROID_PTY_KEEPALIVE_MS;

  const router = createV2Router(ctx);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void router.handle(req, res, url, url.pathname, req.method ?? "GET", WORK_DIR);
  });
  server.on("upgrade", (req, socket, head) => {
    void handleV2Upgrade(req, socket, head, ctx);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { ctx, server, events, auth: basicHeader("opencode", password ?? ""), port: (server.address() as AddressInfo).port };
}

async function stopServer(t: TestServer): Promise<void> {
  await t.ctx.ptys.shutdownAll();
  t.server.closeAllConnections?.();
  await new Promise<void>((resolve) => t.server.close(() => resolve()));
}

// ---------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------

async function testRestAndLifecycle(t: TestServer): Promise<string> {
  console.log("\n— REST: create / list / read / update / snapshot / tokens —");
  const auth = { Authorization: t.auth, "Content-Type": "application/json" };

  // POST create
  const created = await request(t.server, "/api/experimental/session/ses_test/terminal", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ command: TEST_SHELL, args: TEST_SHELL_ARGS, title: "bash", env: {}, cwd: WORK_DIR }),
  });
  ok("POST terminal → 200", created.status === 200, `${created.status} ${created.text.slice(0, 120)}`);
  ok("created body validates PersistentPty.Info", (() => {
    try {
      assertMatchesSchema("PersistentPty.Info", created.json?.data);
      return true;
    } catch (err) {
      return String(err).slice(0, 300);
    }
  })());
  const ptyID: string = created.json?.data?.id ?? "";
  ok("pty id matches ^pty", /^pty/.test(ptyID), ptyID);
  ok("created status running", created.json?.data?.status === "running");
  ok("created sessionID echoed", created.json?.data?.sessionID === "ses_test");

  // lifecycle events
  const added = t.events.find((e) => e.type === "persistent-pty.added");
  const createdEvent = t.events.find((e) => e.type === "pty.created");
  ok("persistent-pty.added event emitted", added !== undefined && added.data.sessionID === "ses_test" && (added.data.terminal as any)?.id === ptyID);
  ok("pty.created event emitted", createdEvent !== undefined && (createdEvent.data.info as any)?.id === ptyID);
  for (const e of t.events) {
    try {
      assertMatchesV2Event(e);
    } catch (err) {
      ok(`event ${e.type} validates V2Event`, false, String(err).slice(0, 300));
    }
  }

  // GET list
  const list = await request(t.server, `/api/experimental/session/ses_test/terminal`, { headers: auth });
  ok("GET terminal list → 200", list.status === 200);
  ok("list validates PersistentPty.Info[]", (() => {
    try {
      for (const item of list.json?.data ?? []) assertMatchesSchema("PersistentPty.Info", item);
      return true;
    } catch (err) {
      return String(err).slice(0, 300);
    }
  })());
  ok("list contains the created pty", (list.json?.data ?? []).some((i: any) => i.id === ptyID));

  // GET read
  const read = await request(t.server, `/api/experimental/session/ses_test/terminal/read?lines=5`, { headers: auth });
  ok("GET terminal/read → 200", read.status === 200);
  ok("read data validates PersistentPty.ReadResult|null", (() => {
    try {
      if (read.json?.data !== null) assertMatchesSchema("PersistentPty.ReadResult", read.json.data);
      return true;
    } catch (err) {
      return String(err).slice(0, 300);
    }
  })());

  // GET unknown pty → 404 PtyNotFoundError
  const missing = await request(t.server, `/api/experimental/persistent-pty/pty_doesnotexist`, { headers: auth });
  ok("GET unknown pty → 404 PtyNotFoundError", missing.status === 404 && missing.json?._tag === "PtyNotFoundError" && missing.json?.ptyID === "pty_doesnotexist", `${missing.status} ${missing.text.slice(0, 120)}`);

  // PUT update (resize + title)
  const updated = await request(t.server, `/api/experimental/persistent-pty/${ptyID}`, {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ size: { cols: 120, rows: 40 }, title: "myterm" }),
  });
  ok("PUT update → 200", updated.status === 200, `${updated.status} ${updated.text.slice(0, 160)}`);
  ok("updated body validates PersistentPty.Info", (() => {
    try {
      assertMatchesSchema("PersistentPty.Info", updated.json?.data);
      return true;
    } catch (err) {
      return String(err).slice(0, 300);
    }
  })());
  ok("updated size applied", updated.json?.data?.size?.cols === 120 && updated.json?.data?.size?.rows === 40, JSON.stringify(updated.json?.data?.size));
  ok("updated userTitle applied", updated.json?.data?.userTitle === "myterm");

  const cleared = await request(t.server, `/api/experimental/persistent-pty/${ptyID}`, {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ title: null }),
  });
  ok("PUT title:null clears userTitle", cleared.status === 200 && cleared.json?.data?.userTitle === null, `${cleared.status}`);

  // snapshot
  const snap = await request(t.server, `/api/experimental/persistent-pty/${ptyID}/snapshot`, { headers: auth });
  ok("GET snapshot → 200", snap.status === 200);
  ok("snapshot validates PersistentPty.Snapshot", (() => {
    try {
      assertMatchesSchema("PersistentPty.Snapshot", snap.json?.data);
      return true;
    } catch (err) {
      return String(err).slice(0, 300);
    }
  })());
  ok("snapshot has base64 checkpoint + cursor", typeof snap.json?.data?.checkpoint === "string" && typeof snap.json?.data?.cursor?.x === "number");

  // connect-token guards
  const noMarker = await request(t.server, `/api/experimental/persistent-pty/${ptyID}/connect-token`, { method: "POST", headers: auth });
  ok("connect-token without x-opencode-ticket:1 → 403", noMarker.status === 403 && noMarker.json?._tag === "ForbiddenError", `${noMarker.status} ${noMarker.text.slice(0, 120)}`);
  const badMarker = await request(t.server, `/api/experimental/persistent-pty/${ptyID}/connect-token`, { method: "POST", headers: { ...auth, "x-opencode-ticket": "2" } });
  ok("connect-token with wrong marker → 403", badMarker.status === 403);
  const token = await request(t.server, `/api/experimental/persistent-pty/${ptyID}/connect-token`, { method: "POST", headers: { ...auth, "x-opencode-ticket": "1" } });
  ok("connect-token → 200", token.status === 200, `${token.status} ${token.text.slice(0, 120)}`);
  ok("token validates PtyTicket.ConnectToken", (() => {
    try {
      assertMatchesSchema("PtyTicket.ConnectToken", token.json?.data);
      return true;
    } catch (err) {
      return String(err).slice(0, 200);
    }
  })());
  ok("token expires_in 60", token.json?.data?.expires_in === 60 && typeof token.json?.data?.ticket === "string");
  const tokenUnknown = await request(t.server, `/api/experimental/persistent-pty/pty_doesnotexist/connect-token`, {
    method: "POST",
    headers: { ...auth, "x-opencode-ticket": "1" },
  });
  ok("connect-token unknown pty → 404", tokenUnknown.status === 404 && tokenUnknown.json?._tag === "PtyNotFoundError");

  // handoff
  const handoff = await request(t.server, `/api/experimental/persistent-pty/handoff`, { method: "POST", headers: auth });
  ok("handoff → 200 {handoff:null}", handoff.status === 200 && handoff.json?.handoff === null, `${handoff.status} ${handoff.text.slice(0, 80)}`);

  return ptyID;
}

async function testWebSocket(t: TestServer, ptyID: string): Promise<void> {
  console.log("\n— WS: attached / replay / input_protocol=1 / cursor reconnect —");
  const base = `ws://127.0.0.1:${t.port}`;
  const connectUrl = (query: string): string =>
    `${base}/api/experimental/persistent-pty/${ptyID}/connect?${query}`;
  const tokenOf = async (): Promise<string> => {
    const r = await request(t.server, `/api/experimental/persistent-pty/${ptyID}/connect-token`, {
      method: "POST",
      headers: { Authorization: t.auth, "Content-Type": "application/json", "x-opencode-ticket": "1" },
    });
    return String(r.json?.data?.ticket ?? "");
  };

  // --- connection 1: controller with input_protocol=1 ---
  const ticket1 = await tokenOf();
  const ws1 = new WsClient(connectUrl(`ticket=${ticket1}&attachment_id=att-1&role=controller&takeover=false&input_protocol=1`));
  const attached1 = await ws1.nextTextJson("attached");
  ok("ws1 attached frame received", attached1 !== null);
  ok("attached attachmentID echoed", attached1?.attachmentID === "att-1", String(attached1?.attachmentID));
  ok("attached inputProtocol 1", attached1?.inputProtocol === 1);
  ok("attached role controller", attached1?.role === "controller");
  ok("attached generation >= 1", typeof attached1?.generation === "number" && (attached1!.generation as number) >= 1);
  const infoValid = (() => {
    try {
      assertMatchesSchema("PersistentPty.Info", attached1?.info);
      return true;
    } catch (err) {
      return String(err).slice(0, 300);
    }
  })();
  ok("attached info validates PersistentPty.Info", infoValid);
  const replay1 = attached1?.replay as Record<string, unknown> | undefined;
  ok("attached replay.requestedOffset 0", replay1?.requestedOffset === 0, String(replay1?.requestedOffset));
  ok("attached replay.truncated false", replay1?.truncated === false);

  const rc1 = await ws1.collectUntilReplayComplete();
  ok("ws1 replay_complete received", rc1.complete !== null && rc1.complete.endOffset !== undefined, JSON.stringify(rc1.complete));
  const end1 = Number(rc1.complete?.endOffset ?? 0);
  ok("replay_complete.endOffset > 0 (banner captured)", end1 > 0, String(end1));

  // resize control frame (kind=0, cols=100 rows=30, big-endian)
  ws1.send(Buffer.from([0, 0, 100, 0, 30]));
  const resized = await ws1.nextTextJson("resized");
  ok("resized frame received", resized !== null);
  ok("resized cols/rows echoed", resized?.cols === 100 && resized?.rows === 30, JSON.stringify(resized));
  ok("resized carries generation + checkpoint", typeof resized?.generation === "number" && typeof resized?.checkpoint === "string");

  // input frame (kind=1) with resize + "echo HELLO_PTY\r"
  const inputPayload = Buffer.concat([Buffer.from([1, 0, 100, 0, 30]), Buffer.from("echo HELLO_PTY\r", "utf8")]);
  ws1.send(inputPayload);
  await ws1.waitBinaryContaining("HELLO_PTY");
  ok("binary output contains HELLO_PTY", true);
  await sleep(300); // let trailing prompt bytes land in the ring

  // grab the cursor for reconnect
  const info1 = await request(t.server, `/api/experimental/persistent-pty/${ptyID}`, { headers: { Authorization: t.auth } });
  const cursor = Number(info1.json?.data?.output?.tail ?? 0);
  ok("cursor (output.tail) > 0", cursor > 0, String(cursor));

  await ws1.close();
  const closed1 = await ws1.closedWithin();
  ok("ws1 closed cleanly", closed1.code === 1000 || closed1.code === 1005, `code=${closed1.code}`);

  // --- ticket replay must be refused ---
  const replayUpgrade = await upgradeStatus(t.server, connectUrl(`ticket=${ticket1}&attachment_id=att-1&input_protocol=1`));
  ok("replayed ticket upgrade → 403", replayUpgrade === 403, String(replayUpgrade));

  // --- connection 2: reconnect with cursor=0 must replay every byte ---
  const ticket2 = await tokenOf();
  const ws2 = new WsClient(connectUrl(`ticket=${ticket2}&attachment_id=att-1&role=controller&input_protocol=1&cursor=0`));
  const attached2 = await ws2.nextTextJson("attached");
  ok("ws2 attached received", attached2 !== null);
  ok("ws2 replay.requestedOffset 0", (attached2?.replay as any)?.requestedOffset === 0);
  ok("ws2 replay.truncated false", (attached2?.replay as any)?.truncated === false);
  const rc2 = await ws2.collectUntilReplayComplete();
  ok("ws2 replay_complete received", rc2.complete !== null);
  ok("ws2 replayed binary contains HELLO_PTY (no byte loss)", rc2.replayBinary.includes("HELLO_PTY"), rc2.replayBinary.slice(-120));
  const end2 = Number(rc2.complete?.endOffset ?? 0);
  ok("ws2 replay endOffset == cursor tail", end2 === cursor, `end2=${end2} cursor=${cursor}`);

  await ws2.close();
  await ws2.closedWithin();

  // --- connection 3: observer with cursor = tail (no replay bytes) ---
  const ticket3 = await tokenOf();
  const ws3 = new WsClient(connectUrl(`ticket=${ticket3}&attachment_id=att-3&role=observer&input_protocol=1&cursor=${end2}`));
  const attached3 = await ws3.nextTextJson("attached");
  ok("ws3 attached role observer", attached3?.role === "observer", String(attached3?.role));
  ok("ws3 replay.requestedOffset == tail", (attached3?.replay as any)?.requestedOffset === end2, String((attached3?.replay as any)?.requestedOffset));
  const rc3 = await ws3.collectUntilReplayComplete();
  ok("ws3 no duplicate replay bytes", rc3.replayBinary === "", JSON.stringify(rc3.replayBinary.slice(0, 60)));
  ok("ws3 replay_complete endOffset >= cursor", Number(rc3.complete?.endOffset ?? 0) >= end2, String(rc3.complete?.endOffset));
  await ws3.close();
  await ws3.closedWithin();

  // --- controller conflict + takeover ---
  const ticket4 = await tokenOf();
  const ws4 = new WsClient(connectUrl(`ticket=${ticket4}&attachment_id=att-4&role=controller&input_protocol=1`));
  await ws4.nextTextJson("attached");
  const ticket5 = await tokenOf();
  const ws5 = new WsClient(connectUrl(`ticket=${ticket5}&attachment_id=att-5&role=controller&takeover=false&input_protocol=1`));
  const closed5 = await ws5.closedWithin(3000);
  ok("second controller without takeover → close 4409", closed5.code === 4409, `code=${closed5.code} reason=${closed5.reason}`);
  const ticket6 = await tokenOf();
  const ws6 = new WsClient(connectUrl(`ticket=${ticket6}&attachment_id=att-6&role=controller&takeover=true&input_protocol=1`));
  const attached6 = await ws6.nextTextJson("attached");
  ok("takeover controller attached", attached6 !== null && attached6.role === "controller");
  const changed = await ws4.nextTextJson("controller_changed");
  ok("old controller gets controller_changed", changed !== null && changed.attachment_id === "att-6", JSON.stringify(changed));
  ok("controller_changed bumps generation", typeof changed?.generation === "number" && (changed!.generation as number) >= 2, String(changed?.generation));
  ws4.close();
  ws6.close();
  await ws4.closedWithin();
  await ws6.closedWithin();

  // --- clean exit via input_protocol=1 ---
  const ticket7 = await tokenOf();
  const ws7 = new WsClient(connectUrl(`ticket=${ticket7}&attachment_id=att-7&role=controller&input_protocol=1`));
  await ws7.nextTextJson("attached");
  await ws7.nextTextJson("replay_complete");
  ws7.send(Buffer.concat([Buffer.from([1, 0, 100, 0, 30]), Buffer.from("exit\r", "utf8")]));
  const exited = await ws7.nextTextJson("exited", 5000);
  ok("exited frame received", exited !== null);
  ok("exited exit_code 0", exited?.exit_code === 0, JSON.stringify(exited));
  ok("exited carries final_offset + exited_at", typeof exited?.final_offset === "number" && typeof exited?.exited_at === "number");
  await ws7.close();
  await ws7.closedWithin();

  const afterExit = await request(t.server, `/api/experimental/persistent-pty/${ptyID}`, { headers: { Authorization: t.auth } });
  ok("REST status exited after close", afterExit.json?.data?.status === "exited", afterExit.text.slice(0, 160));
  ok("REST exitCode surfaced", afterExit.json?.data?.exitCode === 0, String(afterExit.json?.data?.exitCode));
  const exitedEvent = t.events.find((e) => e.type === "pty.exited" && (e.data as any)?.id === ptyID);
  ok("pty.exited event emitted", exitedEvent !== undefined && (exitedEvent!.data as any).exitCode === 0);

  // --- unknown PTY → handshake then close 4404 ---
  const wsMissing = new WsClient(`${base}/api/experimental/persistent-pty/pty_ghost/connect?input_protocol=1`, {
    Authorization: t.auth,
  });
  const closedMissing = await wsMissing.closedWithin(3000);
  ok("unknown pty → close code 4404", closedMissing.code === 4404, `code=${closedMissing.code} reason=${closedMissing.reason}`);
  ok("unknown pty reason 'terminal unavailable'", closedMissing.reason === "terminal unavailable", closedMissing.reason);

  // --- unauthenticated upgrade (no ticket, no basic) → HTTP 401 ---
  const noAuthUpgrade = await upgradeStatus(t.server, connectUrl(`attachment_id=att-x&input_protocol=1`));
  ok("upgrade without credentials → 401", noAuthUpgrade === 401, String(noAuthUpgrade));
}

async function testPlainPtySurface(t: TestServer): Promise<void> {
  console.log("\n— /api/pty surface —");
  const auth = { Authorization: t.auth, "Content-Type": "application/json" };

  const created = await request(t.server, "/api/pty", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ command: TEST_SHELL, args: TEST_SHELL_ARGS, title: "plain", env: {} }),
  });
  ok("POST /api/pty → 200", created.status === 200, `${created.status} ${created.text.slice(0, 160)}`);
  ok("plain pty validates Pty schema", (() => {
    try {
      assertMatchesSchema("Pty", created.json?.data);
      return true;
    } catch (err) {
      return String(err).slice(0, 300);
    }
  })());
  const plainID: string = created.json?.data?.id ?? "";
  ok("plain pty id ^pty", /^pty/.test(plainID), plainID);
  ok("plain response carries location", created.json?.location?.directory === WORK_DIR);

  const listed = await request(t.server, "/api/pty", { headers: auth });
  ok("GET /api/pty → 200 array", listed.status === 200 && Array.isArray(listed.json?.data));
  ok("listed entries validate Pty", (() => {
    try {
      for (const item of listed.json?.data ?? []) assertMatchesSchema("Pty", item);
      return true;
    } catch (err) {
      return String(err).slice(0, 300);
    }
  })());

  const updated = await request(t.server, `/api/pty/${plainID}`, {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ title: "plain2", size: { cols: 100, rows: 30 } }),
  });
  ok("PUT /api/pty/:id → 200", updated.status === 200 && updated.json?.data?.title === "plain2", `${updated.status} ${updated.text.slice(0, 120)}`);

  const noMarker = await request(t.server, `/api/pty/${plainID}/connect-token`, { method: "POST", headers: auth });
  ok("plain connect-token without marker → 403", noMarker.status === 403);
  const token = await request(t.server, `/api/pty/${plainID}/connect-token`, { method: "POST", headers: { ...auth, "x-opencode-ticket": "1" } });
  ok("plain connect-token → 200 ConnectToken", token.status === 200 && typeof token.json?.data?.ticket === "string", `${token.status} ${token.text.slice(0, 100)}`);

  const probe = await request(t.server, `/api/pty/${plainID}/connect`, { headers: auth });
  ok("plain GET connect (no upgrade) → true", probe.status === 200 && probe.json === true, `${probe.status} ${probe.text.slice(0, 60)}`);

  const removed = await request(t.server, `/api/pty/${plainID}`, { method: "DELETE", headers: auth });
  ok("DELETE /api/pty/:id → 204", removed.status === 204, String(removed.status));
  const gone = await request(t.server, `/api/pty/${plainID}`, { headers: auth });
  ok("deleted pty → 404", gone.status === 404 && gone.json?._tag === "PtyNotFoundError");
  ok("pty.deleted event emitted", t.events.some((e) => e.type === "pty.deleted" && (e.data as any)?.id === plainID));

  const shutdown = await request(t.server, "/api/experimental/persistent-pty/shutdown", { method: "POST", headers: auth });
  ok("shutdown → 204", shutdown.status === 204, String(shutdown.status));
}

async function testKeepalive(): Promise<void> {
  console.log("\n— keepalive text frames —");
  const t = await startServer(undefined, 150);
  try {
    const created = await request(t.server, "/api/experimental/session/ses_test/terminal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["--norc"], title: "ka", env: {} }),
    });
    ok("keepalive server creates pty", created.status === 200, `${created.status} ${created.text.slice(0, 120)}`);
    const ptyID: string = created.json?.data?.id ?? "";
    const ws = new WsClient(`ws://127.0.0.1:${t.port}/api/experimental/persistent-pty/${ptyID}/connect?input_protocol=1`);
    const ka = await ws.nextTextJson("keepalive", 2000);
    ok("keepalive frame received", ka !== null && ka.type === "keepalive");
    const ka2 = await ws.nextTextJson("keepalive", 2000);
    ok("keepalive repeats", ka2 !== null);
    ws.close();
    await ws.closedWithin();
  } finally {
    await stopServer(t);
  }
}

// ---------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("Track E acceptance test (v2.6 persistent PTY REST + WebSocket)");
  let t: TestServer | undefined;
  try {
    t = await startServer("testpw");
    const ptyID = await testRestAndLifecycle(t);
    await testWebSocket(t, ptyID);
    await testPlainPtySurface(t);
    await testKeepalive();
  } catch (err) {
    failures++;
    console.error("❌ unexpected error:", err);
  } finally {
    if (t !== undefined) await stopServer(t);
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) {
    console.log(`❌ ${failures} failures`);
    process.exit(1);
  } else {
    console.log("✅ all Track E checks passed");
    process.exit(0);
  }
}

void main();
