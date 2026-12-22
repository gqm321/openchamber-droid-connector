/**
 * BlobStore: persisted binary blobs for the 2.6.6 `experimental/blob` surface
 * plus the `resolveAttachments` glue that turns 2.6.6 prompt file attachments
 * into the adapter's internal Attachment format (attachments.ts).
 *
 * Storage: `<OCDROID_STATE_DIR>/blobs/<blobID>.bin` (bytes) + `<blobID>.json`
 * (metadata). Only `<stateDir>/blobs` (or an injected test root) is ever
 * touched; blob ids are validated against the OpenAPI pattern before they
 * reach a path, symlinks inside the store are never followed, and every
 * file: attachment must realpath into the session directory — no traversal.
 *
 * Uploads and attachments are capped at 20 MB (API-CONTRACT §3.3).
 */

import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BlobStoreLike,
  V2BlobInfo,
  V2FileAttachment,
  V2ResolvedAttachment,
} from "./types.js";

export const MAX_BLOB_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** OpenAPI `Blob.ID`: `^blob_[0-9a-f]{12}[0-9A-Za-z]{14}$`. */
const BLOB_ID_RE = /^blob_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

export function stateDir(): string {
  return process.env.OCDROID_STATE_DIR ?? join(homedir(), ".config", "openchamber-droid-connector");
}

/** Typed rejection reason so routes can map to precise error envelopes. */
export type BlobErrorKind = "too-large" | "invalid-id" | "not-found" | "invalid-uri" | "outside-directory" | "io";

export class BlobError extends Error {
  constructor(
    public readonly kind: BlobErrorKind,
    message: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "BlobError";
  }
}

interface BlobRecord {
  id: string;
  type: V2BlobInfo["type"];
  mime: string;
  bytes: number;
  name: string | null;
  sessionID: string | null;
  metadata: Record<string, unknown> | null;
  time: { created: number; updated: number };
}

/** Sniff a mime type from magic bytes, falling back to the file extension. */
export function sniffMime(bytes: Buffer, name?: string): string {
  if (bytes.length >= 8) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
    if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
    if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WAVE") return "audio/wav";
    if (bytes.subarray(0, 4).toString("ascii") === "%PDF") return "application/pdf";
    if (bytes.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
    if (bytes.subarray(0, 3).toString("ascii") === "ID3") return "audio/mpeg";
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return "audio/ogg";
  }
  const ext = extname(name ?? "").toLowerCase();
  const byExt: Record<string, string> = {
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".csv": "text/csv",
    ".html": "text/html",
    ".xml": "application/xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
  };
  return byExt[ext] ?? "application/octet-stream";
}

function blobTypeOf(mime: string): V2BlobInfo["type"] {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "file";
}

function newBlobId(): string {
  // 12 hex chars + 14 alphanumeric chars — exactly the OpenAPI Blob.ID shape.
  const hex = randomBytes(6).toString("hex");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let tail = "";
  for (const b of randomBytes(14)) tail += alphabet[b % alphabet.length];
  return `blob_${hex}${tail}`;
}

function withinRoot(child: string, root: string): boolean {
  const rel = relative(root, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export interface BlobStoreOptions {
  /** Overrides `<OCDROID_STATE_DIR>/blobs` (tests inject a temp directory). */
  root?: string;
  now?: () => number;
}

export class BlobStore implements BlobStoreLike {
  readonly root: string;
  private readonly rootReal: string;
  private readonly now: () => number;

  constructor(opts: BlobStoreOptions = {}) {
    this.root = resolve(opts.root ?? join(stateDir(), "blobs"));
    this.now = opts.now ?? Date.now;
    mkdirSync(this.root, { recursive: true });
    this.rootReal = realpathSync(this.root);
  }

  // ------------------------------------------------------------------
  // paths & persistence
  // ------------------------------------------------------------------

  private validId(blobID: string): boolean {
    return BLOB_ID_RE.test(blobID);
  }

  private bytesPath(blobID: string): string {
    if (!this.validId(blobID)) throw new BlobError("invalid-id", `invalid blob id: ${blobID}`);
    return join(this.root, `${blobID}.bin`);
  }

  private metaPath(blobID: string): string {
    if (!this.validId(blobID)) throw new BlobError("invalid-id", `invalid blob id: ${blobID}`);
    return join(this.root, `${blobID}.json`);
  }

  /** Read a path inside the store, refusing symlinks and anything outside it. */
  private safeRead(path: string, kind: "meta" | "bytes"): Buffer | undefined {
    let real: string;
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink()) return undefined; // never follow links in the store
      real = realpathSync(path);
    } catch {
      return undefined;
    }
    if (!withinRoot(real, this.rootReal)) return undefined;
    try {
      const buf = readFileSync(path);
      if (kind === "bytes" && buf.length > MAX_BLOB_BYTES) return undefined;
      return buf;
    } catch {
      return undefined;
    }
  }

  private parseRecord(raw: Buffer): BlobRecord | undefined {
    try {
      const rec = JSON.parse(raw.toString("utf8")) as BlobRecord;
      if (typeof rec?.id !== "string" || !this.validId(rec.id)) return undefined;
      if (typeof rec?.mime !== "string" || typeof rec?.bytes !== "number") return undefined;
      if (rec.time === undefined || typeof rec.time.created !== "number") return undefined;
      return rec;
    } catch {
      return undefined;
    }
  }

  private loadRecord(blobID: string): BlobRecord | undefined {
    const raw = this.safeRead(this.metaPath(blobID), "meta");
    return raw === undefined ? undefined : this.parseRecord(raw);
  }

  private persistRecord(rec: BlobRecord): void {
    const path = this.metaPath(rec.id);
    // "wx"-like atomicity is overkill here; the id is unique and paths are
    // validated, so plain write is safe.
    writeFileSync(path, JSON.stringify(rec), { flag: "w" });
  }

  // ------------------------------------------------------------------
  // BlobStoreLike
  // ------------------------------------------------------------------

  async put(name: string, bytes: Buffer, sessionID?: string, mimeHint?: string): Promise<V2BlobInfo> {
    if (bytes.length > MAX_BLOB_BYTES) {
      throw new BlobError("too-large", `blob exceeds the ${MAX_BLOB_BYTES} byte limit (${bytes.length} bytes)`);
    }
    const id = newBlobId();
    // A generic binary content-type carries no information: sniff instead.
    const hinted = mimeHint !== undefined && mimeHint !== "" && mimeHint !== "application/octet-stream";
    const mime = hinted ? mimeHint! : sniffMime(bytes, name);
    const t = this.now();
    const rec: BlobRecord = {
      id,
      type: blobTypeOf(mime),
      mime,
      bytes: bytes.length,
      name: name !== "" ? name : null,
      sessionID: sessionID ?? null,
      metadata: null,
      time: { created: t, updated: t },
    };
    this.persistRecord(rec);
    writeFileSync(this.bytesPath(id), bytes, { flag: "wx" });
    return this.toInfo(rec);
  }

  list(): V2BlobInfo[] {
    let entries: string[] = [];
    try {
      entries = readdirSync(this.root);
    } catch {
      return [];
    }
    const infos: Array<{ rec: BlobRecord; key: string }> = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const raw = this.safeRead(join(this.root, entry), "meta");
      const rec = raw === undefined ? undefined : this.parseRecord(raw);
      if (rec === undefined) continue;
      infos.push({ rec, key: `${String(rec.time.created).padStart(16, "0")}:${rec.id}` });
    }
    infos.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0)); // newest first
    return infos.map((x) => this.toInfo(x.rec));
  }

  get(blobID: string): V2BlobInfo | undefined {
    if (!this.validId(blobID)) return undefined;
    const rec = this.loadRecord(blobID);
    return rec === undefined ? undefined : this.toInfo(rec);
  }

  read(blobID: string): Buffer | undefined {
    if (!this.validId(blobID)) return undefined;
    if (this.loadRecord(blobID) === undefined) return undefined;
    return this.safeRead(this.bytesPath(blobID), "bytes");
  }

  delete(blobID: string): boolean {
    if (!this.validId(blobID)) return false;
    const existed = this.loadRecord(blobID) !== undefined;
    if (!existed) return false;
    try {
      rmSync(this.metaPath(blobID), { force: true });
      rmSync(this.bytesPath(blobID), { force: true });
    } catch (err) {
      throw new BlobError("io", `could not delete blob ${blobID}`, err instanceof Error ? err.message : String(err));
    }
    return true;
  }

  /** PATCH /api/experimental/blob/{id}: change name/metadata only. */
  update(blobID: string, patch: { name?: string | null; metadata?: Record<string, unknown> | null }): V2BlobInfo | undefined {
    const rec = this.loadRecord(blobID);
    if (rec === undefined) return undefined;
    if (patch.name !== undefined) rec.name = patch.name;
    if (patch.metadata !== undefined) rec.metadata = patch.metadata;
    rec.time = { ...rec.time, updated: this.now() };
    this.persistRecord(rec);
    return this.toInfo(rec);
  }

  /** Weak-ish validator for `If-None-Match` / `ETag` on content reads. */
  etag(blobID: string, bytes: Buffer): string {
    return `"${createHash("sha1").update(bytes).digest("hex")}"`;
  }

  private toInfo(rec: BlobRecord): V2BlobInfo {
    return {
      type: rec.type,
      id: rec.id,
      mime: rec.mime,
      bytes: rec.bytes,
      time: { created: rec.time.created, updated: rec.time.updated },
      ...(rec.sessionID !== null ? { sessionID: rec.sessionID } : { sessionID: null }),
      ...(rec.name !== null ? { name: rec.name } : { name: null }),
      ...(rec.metadata !== null ? { metadata: rec.metadata } : { metadata: null }),
    };
  }

  // ------------------------------------------------------------------
  // resolveAttachments (API-CONTRACT §3.3)
  // ------------------------------------------------------------------

  /**
   * Resolve 2.6.6 prompt file attachments into the adapter's Attachment
   * format (`{ mime, filename?, url }` as attachments.ts expects).
   *
   * Supported URIs:
   *  - `data:<mime>;base64,…` / `data:<mime>,<urlencoded>`
   *  - `file:<absPath>` (optionally `?start=N&end=M` — 1-based inclusive
   *    line slice for text files)
   *  - blob references: `blob:<id>`, `blob://<id>` or a bare stored blob id
   *
   * Every file path must realpath into `directory` (no `..`, no symlink
   * escape, no absolute escape) and stay under 20 MB; violations throw a
   * `BlobError` so the prompt route can answer a precise 4xx.
   */
  async resolveAttachments(files: V2FileAttachment[], directory: string): Promise<V2ResolvedAttachment[]> {
    const out: V2ResolvedAttachment[] = [];
    for (const file of files ?? []) {
      if (file === undefined || file === null) continue;
      const uri = typeof file?.uri === "string" ? file.uri.trim() : "";
      if (uri === "") continue; // placeholder entries are skipped, not fatal
      const filename = typeof file?.name === "string" && file.name !== "" ? file.name : undefined;
      out.push(await this.resolveOne(uri, directory, filename));
    }
    return out;
  }

  private async resolveOne(uri: string, directory: string, filename?: string): Promise<V2ResolvedAttachment> {
    if (uri.startsWith("data:")) return this.resolveDataUrl(uri, filename);
    if (uri.startsWith("blob:") || BLOB_ID_RE.test(uri)) return this.resolveBlobRef(uri, filename);
    if (uri.startsWith("file:")) return this.resolveFileUrl(uri, directory, filename);
    if (uri.startsWith("media:")) {
      // `media:` refs point at attachments of past messages. This adapter has
      // no persisted media registry (user message parts keep their data: URLs
      // inline), so answer the standard 400 instead of failing opaquely.
      throw new BlobError(
        "invalid-uri",
        "media: attachments from past messages are not stored by this adapter; re-attach the file as a data: URL, file: URL or uploaded blob",
      );
    }
    throw new BlobError(
      "invalid-uri",
      `unsupported attachment URI scheme: ${uri.slice(0, 40)}`,
      "supported: data:, file:<path>[?start=&end=], blob:<id>",
    );
  }

  private resolveDataUrl(uri: string, filename?: string): V2ResolvedAttachment {
    const m = /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/s.exec(uri);
    if (m === null) throw new BlobError("invalid-uri", "malformed data: URL");
    const isBase64 = (m[2] ?? "").split(";").includes("base64");
    let bytes: Buffer;
    try {
      bytes = isBase64 ? Buffer.from(m[3]!, "base64") : Buffer.from(decodeURIComponent(m[3]!), "utf8");
    } catch {
      throw new BlobError("invalid-uri", "data: URL payload is not valid base64/percent encoding");
    }
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new BlobError("too-large", `attachment exceeds the ${MAX_ATTACHMENT_BYTES} byte limit (${bytes.length} bytes)`);
    }
    const mime = m[1] !== "" ? m[1]! : "application/octet-stream";
    return { mime, url: uri, ...(filename !== undefined ? { filename } : {}) };
  }

  private resolveBlobRef(uri: string, filename?: string): V2ResolvedAttachment {
    const id = uri.replace(/^blob:\/\//, "").replace(/^blob:/, "").trim();
    if (!this.validId(id)) throw new BlobError("invalid-id", `unknown blob reference: ${uri.slice(0, 40)}`);
    const rec = this.loadRecord(id);
    const bytes = rec === undefined ? undefined : this.read(id);
    if (rec === undefined || bytes === undefined) throw new BlobError("not-found", `blob not found: ${id}`);
    const mime = rec.mime !== "" ? rec.mime : "application/octet-stream";
    const name = filename ?? (rec.name !== null && rec.name !== "" ? rec.name : undefined);
    return { mime, url: `data:${mime};base64,${bytes.toString("base64")}`, ...(name !== undefined ? { filename: name } : {}) };
  }

  private resolveFileUrl(uri: string, directory: string, filename?: string): V2ResolvedAttachment {
    let parsed: URL;
    let path: string;
    try {
      parsed = new URL(uri);
      if (parsed.protocol !== "file:") throw new BlobError("invalid-uri", "not a file: URL");
      if (parsed.hostname !== "" && parsed.hostname !== "localhost") {
        throw new BlobError("invalid-uri", "file: URL with a remote host is not supported");
      }
      path = fileURLToPath(parsed);
    } catch (err) {
      if (err instanceof BlobError) throw err;
      throw new BlobError("invalid-uri", `malformed file: URL: ${uri.slice(0, 80)}`);
    }
    if (!isAbsolute(path)) throw new BlobError("invalid-uri", "file: URL must reference an absolute path");

    // The session directory is the security boundary.
    let dirReal: string;
    try {
      dirReal = realpathSync(resolve(directory));
    } catch {
      throw new BlobError("outside-directory", `session directory does not exist: ${directory}`);
    }

    let real: string;
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink()) {
        throw new BlobError("outside-directory", "attachment is a symbolic link (symlink escapes are not allowed)");
      }
      real = realpathSync(path);
    } catch (err) {
      if (err instanceof BlobError) throw err;
      throw new BlobError("io", `attachment file could not be read: ${path}`);
    }
    if (!withinRoot(real, dirReal)) {
      throw new BlobError("outside-directory", `attachment escapes the session directory: ${path}`);
    }
    const st = statSync(real);
    if (st.isDirectory()) throw new BlobError("invalid-uri", "attachment must be a file, not a directory");
    if (st.size > MAX_ATTACHMENT_BYTES) {
      throw new BlobError("too-large", `attachment exceeds the ${MAX_ATTACHMENT_BYTES} byte limit (${st.size} bytes)`);
    }

    // Optional 1-based inclusive line slice: ?start=N&end=M (text files).
    const startRaw = parsed.searchParams.get("start");
    const endRaw = parsed.searchParams.get("end");
    if (startRaw !== null || endRaw !== null) {
      const start = startRaw === null ? 1 : Number.parseInt(startRaw, 10);
      const end = endRaw === null ? Number.MAX_SAFE_INTEGER : Number.parseInt(endRaw, 10);
      if (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || end < start) {
        throw new BlobError("invalid-uri", "invalid ?start=&end= line slice (expect 1-based integers with start ≤ end)");
      }
      const raw = readFileSync(real, "utf8");
      const lines = raw.split("\n");
      const sliced = lines.slice(start - 1, end).join("\n");
      // Slices are text by construction; pick the extension mime when it is
      // text-ish, otherwise plain text.
      const extMime = sniffMime(Buffer.alloc(0), real);
      const mime = extMime === "application/octet-stream" ? "text/plain" : extMime;
      const name = filename ?? basename(real);
      return { mime, url: `data:${mime};base64,${Buffer.from(sliced, "utf8").toString("base64")}`, filename: name };
    }

    const bytes = readFileSync(real);
    const mime = sniffMime(bytes, filename ?? real);
    const name = filename ?? basename(real);
    return { mime, url: `file://${real}`, ...(name !== undefined ? { filename: name } : {}) };
  }
}
