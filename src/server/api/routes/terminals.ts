import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Hono } from "hono";
import { WebSocketServer } from "ws";
import { TERMINAL_WS_PREFIX, TERMINAL_WS_SUFFIX } from "../../../contract/terminal.js";
import type { ApiEnv, ApiServices } from "../context.js";
import { jsonBody, readJson } from "../middleware/body.js";
import { clientIpFromIncoming, IpRateLimiter, isEncryptedRequest } from "../middleware/rate-limit.js";
import { sessionCookieName } from "./account.js";

/** REST routes for persistent interactive terminals (A103). */
export function terminalRoutes(terminals: ApiServices["terminals"]) {
  const routes = new Hono<ApiEnv>();
  routes.get("/", c => {
    const environmentId = c.req.query("environmentId");
    return c.json({ terminals: terminals.list(environmentId || undefined) });
  });
  routes.post("/", jsonBody, async c => {
    const input = await readJson(c);
    const session = await terminals.create(String(input.environmentId ?? ""), {
      name: input.name,
      cols: input.cols,
      rows: input.rows,
      shell: input.shell,
      cwd: input.cwd,
    });
    return c.json(session, 201);
  });
  routes.patch("/:id", jsonBody, async c => {
    const input = await readJson(c);
    return c.json(terminals.rename(c.req.param("id"), input.name));
  });
  routes.post("/:id/restart", jsonBody, async c => {
    const input = await readJson(c);
    return c.json(await terminals.restart(c.req.param("id"), { cols: input.cols, rows: input.rows }));
  });
  routes.delete("/:id", c => {
    terminals.close(c.req.param("id"));
    return c.json({ ok: true });
  });
  return routes;
}

const wsServer = new WebSocketServer({
  noServer: true,
  maxPayload: 16 * 2 ** 20,
  perMessageDeflate: {
    zlibDeflateOptions: { level: 3, memLevel: 7 },
    zlibInflateOptions: { chunkSize: 16 * 1024 },
    clientNoContextTakeover: false,
    serverNoContextTakeover: false,
    serverMaxWindowBits: 12,
    clientMaxWindowBits: 12,
    concurrencyLimit: 10,
    threshold: 128,
  },
});
const unauthTerminalWsLimiter = new IpRateLimiter({ maxPerWindow: 30, windowMs: 60_000, burst: 15 });

/** Parses a cookie value from the HTTP `Cookie` header without pulling in extra parsers. */
function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try { return decodeURIComponent(raw); } catch { return raw; }
    }
  }
  return undefined;
}

/** Handles WebSocket upgrades for `/api/terminals/:id/ws` (A103), enforcing owner session cookie auth,
 * scheme+host Origin validation, unauth rate limiting, and session-bound revocation disconnect (F6/F13). */
export function upgradeTerminal(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  services: ApiServices,
  trustProxy = false,
): boolean {
  const pathname = new URL(request.url ?? "/", "http://jarvy").pathname;
  if (!pathname.startsWith(TERMINAL_WS_PREFIX) || !pathname.endsWith(TERMINAL_WS_SUFFIX)) return false;
  const id = pathname.slice(TERMINAL_WS_PREFIX.length, -TERMINAL_WS_SUFFIX.length);
  if (!id || id.includes("/")) {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return true;
  }
  const ip = clientIpFromIncoming(request, trustProxy);
  const secure = isEncryptedRequest(request, trustProxy);
  const origin = request.headers.origin;
  if (origin) {
    let sameOrigin = false;
    try {
      const parsed = new URL(origin);
      sameOrigin = parsed.host === request.headers.host && parsed.protocol === (secure ? "https:" : "http:");
    } catch { /* untrusted origin */ }
    if (!sameOrigin) {
      services.account.audit("ws_terminal_origin_denied", ip, `origin=${origin.slice(0, 120)}`);
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return true;
    }
  }
  const cookieName = sessionCookieName(services.account.instance, secure);
  const token = readCookie(request.headers.cookie, cookieName);
  const userAgent = request.headers["user-agent"] ?? "";
  if (!token || !services.account.authenticated(token, { ip, userAgent })) {
    const retry = unauthTerminalWsLimiter.take(ip);
    if (retry > 0) {
      services.account.audit("rate_limited", ip, `WS ${pathname}`);
      socket.end(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${retry}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return true;
    }
    services.account.audit("ws_auth_failed", ip, `WS ${pathname}`);
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return true;
  }
  if (!services.terminals.has(id)) {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return true;
  }
  const sessionHash = services.account.sessionTokenHash(token);
  if ("setKeepAlive" in socket && typeof socket.setKeepAlive === "function") {
    socket.setKeepAlive(true, 15_000);
  }
  wsServer.handleUpgrade(request, socket, head, ws => services.terminals.attach(id, ws, sessionHash));
  return true;
}
