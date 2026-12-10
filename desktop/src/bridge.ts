import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tcpConnect, type Socket } from "node:net";
import { extname, join, resolve } from "node:path";
import { connect as tlsConnect } from "node:tls";

/** Hardened localhost UI bridge for Jarvy Desktop (A117):
 * - Serves bundled `dist/web/` static assets locally so the remote Jarvy server can run with `--no-web` (zero public web surface).
 * - Proxies `/api/*` HTTP, SSE, streaming uploads/downloads, and `/api/terminals/:id/ws` WebSockets to the remote server over
 *   pinned TLS (`ca`) while injecting `X-Jarvy-Gate` for Stealth API Gate (`--api-gate`) servers.
 * - Requires a per-launch 256-bit `X-Jarvy-Bridge` header (attached exclusively by Electron's `webRequest` hook, never exposed to
 *   page JS) so other local browsers or processes on the machine cannot access the bridge port. */

export const BRIDGE_HEADER = "x-jarvy-bridge";
/** Stable non-ephemeral localhost port preferred by Jarvy Desktop so Chromium's origin-scoped localStorage survives restarts. */
export const DEFAULT_BRIDGE_PORT = 27841;

const HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade",
  "proxy-authorization", "proxy-authenticate",
]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

function constantTimeMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  return timingSafeEqual(sha256(provided), sha256(expected));
}

function stripSecureAttribute(cookieLine: string): string {
  return cookieLine.replace(/;\s*secure\b/gi, "");
}

export interface DesktopBridgeOptions {
  /** Bundled static web root (`dist/web`); if absent, non-`/api/*` requests fall back to upstream. */
  webDir: string;
  /** Remote Jarvy server origin (e.g. `https://jarvy.example.com`). */
  server: string;
  /** Pinned self-signed root CA PEM, or `null` to verify using system CAs. */
  ca: string | null;
  /** Optional Stealth API Gate key sent in `X-Jarvy-Gate`. */
  gateKey: string | null;
  /** Preferred localhost port (`0` or omitted uses an ephemeral port); falls back to `0` on `EADDRINUSE`/`EACCES`. */
  port?: number;
}

export class DesktopBridge {
  readonly secret = randomBytes(32).toString("base64url");
  private readonly upstream: URL;
  private readonly webRoot: string;
  private readonly hasBundledWeb: boolean;
  private server: Server | null = null;
  private listenPort = 0;

  constructor(private readonly options: DesktopBridgeOptions) {
    this.upstream = new URL(options.server);
    this.webRoot = resolve(options.webDir);
    this.hasBundledWeb = existsSync(join(this.webRoot, "index.html"));
  }

  get port(): number {
    return this.listenPort;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.listenPort}`;
  }

  get wsOrigin(): string {
    return `ws://127.0.0.1:${this.listenPort}`;
  }

  get remoteOrigin(): string {
    return this.upstream.origin;
  }

  async start(): Promise<string> {
    if (this.server) return this.origin;
    const srv = createServer(
      { requestTimeout: 0, headersTimeout: 30_000, keepAliveTimeout: 30_000 },
      (req, res) => this.handleHttp(req, res),
    );
    srv.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket as Socket, head));
    const listen = (port: number) => new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: NodeJS.ErrnoException) => { srv.off("listening", onListening); rejectListen(err); };
      const onListening = () => {
        srv.off("error", onError);
        const addr = srv.address();
        this.listenPort = typeof addr === "object" && addr ? addr.port : 0;
        resolveListen();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(port, "127.0.0.1");
    });
    const preferred = Number.isInteger(this.options.port) && this.options.port! >= 1024 && this.options.port! <= 65535
      ? this.options.port! : 0;
    try {
      await listen(preferred);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (preferred !== 0 && (code === "EADDRINUSE" || code === "EACCES")) {
        await listen(0);
      } else {
        throw error;
      }
    }
    this.server = srv;
    return this.origin;
  }

  close(): void {
    const srv = this.server;
    this.server = null;
    this.listenPort = 0;
    srv?.close();
    srv?.closeAllConnections?.();
  }

  private authorized(req: IncomingMessage): boolean {
    const raw = req.headers[BRIDGE_HEADER];
    const token = Array.isArray(raw) ? raw[0] : raw;
    return constantTimeMatch(token, this.secret);
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    if (!this.authorized(req)) {
      res.writeHead(403, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("Forbidden");
      return;
    }
    const urlPath = req.url ?? "/";
    let pathname = "/";
    try { pathname = new URL(urlPath, "http://127.0.0.1").pathname; } catch { pathname = "/"; }

    if (pathname.startsWith("/api/") || pathname === "/api" || !this.hasBundledWeb) {
      this.proxyHttp(req, res);
      return;
    }
    this.serveStatic(req, res, pathname);
  }

  private serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" }).end("Method Not Allowed");
      return;
    }
    let decoded = pathname;
    try { decoded = decodeURIComponent(pathname); } catch { decoded = "/"; }
    const rel = decoded.replace(/^\/+/, "");
    let filePath = resolve(this.webRoot, rel || "index.html");
    if (!filePath.startsWith(`${this.webRoot}${join("/", "")}`) && filePath !== this.webRoot) {
      res.writeHead(403, { "Content-Type": "text/plain" }).end("Forbidden");
      return;
    }
    let isFile = false;
    try { isFile = statSync(filePath).isFile(); } catch { isFile = false; }
    if (!isFile) filePath = join(this.webRoot, "index.html");

    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const isHtml = filePath.endsWith("index.html");
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": isHtml ? "no-store" : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    if (req.method === "HEAD") { res.end(); return; }
    const stream = createReadStream(filePath);
    stream.on("error", () => { if (!res.headersSent) res.writeHead(500).end(); else res.destroy(); });
    stream.pipe(res);
  }

  private buildUpstreamHeaders(req: IncomingMessage, upgrade: boolean): OutgoingHttpHeaders {
    const out: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = name.toLowerCase();
      if (lower === BRIDGE_HEADER || lower === "host" || lower === "origin" || lower === "referer") continue;
      if (HOP_HEADERS.has(lower) && !(upgrade && (lower === "upgrade" || lower === "connection"))) continue;
      out[lower] = value;
    }
    out.host = this.upstream.host;
    if (req.headers.origin) out.origin = this.upstream.origin;
    if (this.options.gateKey) out["x-jarvy-gate"] = this.options.gateKey;
    return out;
  }

  private proxyHttp(req: IncomingMessage, res: ServerResponse): void {
    const secure = this.upstream.protocol === "https:";
    const targetUrl = new URL(req.url ?? "/", this.upstream);
    const upstreamReq = (secure ? httpsRequest : httpRequest)(targetUrl, {
      method: req.method,
      headers: this.buildUpstreamHeaders(req, false),
      ...(secure && this.options.ca ? { ca: this.options.ca } : {}),
    }, upstreamRes => {
      const headers: OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue;
        const lower = name.toLowerCase();
        if (HOP_HEADERS.has(lower) || lower === "strict-transport-security") continue;
        if (lower === "set-cookie") {
          const lines = Array.isArray(value) ? value : [value];
          headers[lower] = lines.map(stripSecureAttribute);
          continue;
        }
        headers[lower] = value;
      }
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, headers);
      upstreamRes.pipe(res);
      upstreamRes.on("error", () => res.destroy());
    });
    upstreamReq.on("error", error => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify({ error: `Upstream unreachable: ${error.message}` }));
      } else {
        res.destroy();
      }
    });
    res.on("close", () => { if (!res.writableFinished) upstreamReq.destroy(); });
    req.pipe(upstreamReq);
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    if (!this.authorized(req)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const secure = this.upstream.protocol === "https:";
    const host = this.upstream.hostname.replace(/^\[|\]$/g, "");
    const port = this.upstream.port ? Number(this.upstream.port) : (secure ? 443 : 80);
    const target: Socket = secure
      ? tlsConnect({ host, port, servername: host, ...(this.options.ca ? { ca: this.options.ca } : {}) })
      : tcpConnect(port, host);

    let connected = false;
    const onConnect = () => {
      connected = true;
      const headers = this.buildUpstreamHeaders(req, true);
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}`];
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
      }
      target.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) target.write(head);
      socket.pipe(target);
      target.pipe(socket);
    };
    target.once(secure ? "secureConnect" : "connect", onConnect);
    target.on("error", () => {
      if (!connected) socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      else socket.destroy();
    });
    socket.on("error", () => target.destroy());
    socket.on("close", () => target.destroy());
    target.on("close", () => socket.destroy());
  }
}
