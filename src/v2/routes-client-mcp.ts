/**
 * HTTP + WebSocket routes for OpenCode 2.6.6 client-hosted MCP servers:
 *
 *   POST /api/experimental/client-mcp/token?name=...&location[directory]=...
 *   GET  /api/experimental/client-mcp?name=...&location[directory]=...&ticket=...   (WS upgrade)
 *
 * Follows OpenAPI 2.6.6 strictly:
 *  - `POST .../token` requires header `x-opencode-ticket: 1` (403 otherwise)
 *    and returns `{ location: { directory }, data: { ticket, expires_in: 60 } }`.
 *  - `GET /api/experimental/client-mcp` validates `name` against
 *    `/^[a-zA-Z0-9_-]+$/`, checks Basic Auth or a single-use ticket scoped to
 *    `(directory, name)`, then attaches the socket to `ClientMcpHub`.
 */

import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import {
  CLIENT_MCP_NAME_RE,
  clientMcpTicketScope,
  type ClientMcpHub,
} from "./client-mcp.js";
import {
  directoryOf,
  V2_ERROR_TAGS,
  type V2Context,
  type V2SubRouter,
  type V2UpgradeHandler,
} from "./types.js";

const CONNECT_TOKEN_TTL_SEC = 60;

export function createClientMcpRoutes(ctx: V2Context, hub: ClientMcpHub): V2SubRouter {
  return (req, res, url, path, method, directory): boolean => {
    if (path === "/api/experimental/client-mcp/token") {
      if (method !== "POST") {
        ctx.sendError(res, 405, V2_ERROR_TAGS.invalidRequest, `method not allowed: ${method}`);
        return true;
      }
      if (!hub.enabled) {
        ctx.sendError(res, 501, V2_ERROR_TAGS.notImplemented, "client-mcp bridge is disabled (OCDROID_CLIENT_MCP=0)");
        return true;
      }
      if (req.headers["x-opencode-ticket"] !== "1") {
        ctx.sendError(res, 403, V2_ERROR_TAGS.forbidden, "x-opencode-ticket: 1 header is required");
        return true;
      }
      const name = url.searchParams.get("name") ?? "";
      if (!CLIENT_MCP_NAME_RE.test(name)) {
        ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "name must match /^[a-zA-Z0-9_-]+$/");
        return true;
      }
      const ticket = ctx.tickets.issue(clientMcpTicketScope(directory, name), CONNECT_TOKEN_TTL_SEC);
      ctx.sendJson(res, 200, {
        location: { directory },
        data: { ticket, expires_in: CONNECT_TOKEN_TTL_SEC },
      });
      return true;
    }

    if (path === "/api/experimental/client-mcp") {
      if (method !== "GET") {
        ctx.sendError(res, 405, V2_ERROR_TAGS.invalidRequest, `method not allowed: ${method}`);
        return true;
      }
      ctx.sendError(res, 400, V2_ERROR_TAGS.invalidRequest, "WebSocket upgrade required");
      return true;
    }

    return false;
  };
}

export function createClientMcpUpgradeHandler(ctx: V2Context, hub: ClientMcpHub): V2UpgradeHandler {
  const wss = new WebSocketServer({ noServer: true });

  return (req, socket, head, url): boolean => {
    if (url.pathname !== "/api/experimental/client-mcp") return false;

    if (!hub.enabled) {
      rejectUpgrade(socket, 501, V2_ERROR_TAGS.notImplemented, "client-mcp bridge is disabled (OCDROID_CLIENT_MCP=0)");
      return true;
    }

    const name = url.searchParams.get("name") ?? "";
    if (!CLIENT_MCP_NAME_RE.test(name)) {
      rejectUpgrade(socket, 400, V2_ERROR_TAGS.invalidRequest, "name must match /^[a-zA-Z0-9_-]+$/");
      return true;
    }

    const directory = directoryOf(url, req, ctx.defaultDirectory);
    const verdict = ctx.auth.checkUpgrade(req, url, clientMcpTicketScope(directory, name));
    if (!verdict.ok) {
      rejectUpgrade(
        socket,
        verdict.status,
        verdict.status === 401 ? V2_ERROR_TAGS.unauthorized : V2_ERROR_TAGS.forbidden,
        verdict.message,
      );
      return true;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      hub.attach(directory, name, ws);
    });
    return true;
  };
}

function rejectUpgrade(socket: Duplex, status: number, tag: string, message: string): void {
  const reason =
    status === 400
      ? "Bad Request"
      : status === 401
        ? "Unauthorized"
        : status === 403
          ? "Forbidden"
          : status === 501
            ? "Not Implemented"
            : "Error";
  const body = JSON.stringify({ _tag: tag, message });
  const text =
    `HTTP/1.1 ${status} ${reason}\r\n` +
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
