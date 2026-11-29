import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { ApiServices } from "./context.js";
import { clientIpFromIncoming, IpRateLimiter, isEncryptedRequest } from "./middleware/rate-limit.js";
import { dualProtocol, encrypted, redirectsToHttps, redirectToHttps, type JarvyServer } from "./server.js";
import { sessionCookieName } from "./routes/account.js";
import { portPage, type PortPage } from "./views/port-page.js";

type Services = Pick<ApiServices, "bots" | "account" | "connection">;
type Caller = { owner: true; sessionHash: string } | { bot: string } | "redirect" | null;
const STATUS: Record<PortPage, number> = { signin: 401, stopped: 503, unreachable: 502, missing: 404 };
const SAFE_HOST_RE = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;

function cookie(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

export interface PublishedOptions {
  tlsOnly?: boolean;
  trustProxy?: boolean;
}

/** The ports Bots published (A74), each on a port of Jarvy's, served like Jarvy's own: both protocols on one port,
 * with its certificate. Enforces session auth (or sandbox IP), unauth rate limiting, optional `--tls-only`, and
 * immediately closes owner WebSockets when their session is logged out or revoked (F6/F13/F14). */
export class PublishedListeners {
  private readonly open = new Map<number, JarvyServer>();
  private readonly upgradedSockets = new Map<Socket, string>();
  private readonly unauthLimiter = new IpRateLimiter({ maxPerWindow: 60, windowMs: 60_000, burst: 25 });
  private queue: Promise<void> = Promise.resolve();
  private unsubscribe?: () => void;
  private unsubscribeRevoke?: () => void;
  private closed = false;
  constructor(
    private readonly services: Services,
    private readonly tls: { key: string; cert: string } | null,
    private readonly host: string,
    private readonly jarvyPort: number,
    private readonly options: PublishedOptions = {},
  ) {}

  start(): void {
    this.unsubscribe = this.services.bots.ports.onChange(() => this.sync());
    this.unsubscribeRevoke = this.services.account.onSessionsRevoked(revoked => {
      for (const [socket, sessionHash] of [...this.upgradedSockets.entries()]) {
        if (revoked.has(sessionHash)) {
          this.upgradedSockets.delete(socket);
          socket.destroy();
        }
      }
    });
    this.sync();
  }
  stopAccepting(): void {
    this.closed = true;
    this.unsubscribe?.();
    for (const server of this.open.values()) server.stopAccepting();
  }
  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribeRevoke?.();
    for (const socket of this.upgradedSockets.keys()) socket.destroy();
    this.upgradedSockets.clear();
    for (const server of this.open.values()) server.close();
    this.open.clear();
  }
  private sync(): void {
    this.queue = this.queue.then(() => this.follow()).catch(error => console.error("[ports] listening failed", { error: (error as Error).message }));
  }
  private async follow(): Promise<void> {
    if (this.closed) return;
    const ports = this.services.bots.ports, records = ports.all(), wanted = new Set(records.map(record => record.hostPort));
    for (const [hostPort, server] of this.open) if (!wanted.has(hostPort)) { server.close(); this.open.delete(hostPort); }
    for (const record of records) {
      if (this.open.has(record.hostPort)) continue;
      const hostPort = record.hostPort;
      const server = dualProtocol(
        this.tls,
        (request, response) => void this.serve(hostPort, request, response).catch(() => response.destroy()),
        (request, socket, head) => void this.upgrade(hostPort, request, socket, head).catch(() => socket.destroy()),
        { ...(this.options.tlsOnly ? { tlsOnly: true } : {}) },
      );
      try { await server.listen(hostPort, this.host); this.open.set(hostPort, server); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") { console.error(`[ports] can't listen on ${hostPort}`, { error: (error as Error).message }); continue; }
        console.warn(`[ports] ${hostPort} is taken by another program; moving ${record.name} to a free port`);
        await ports.relocate(record).catch(reason => console.error("[ports] no free port", { error: (reason as Error).message }));
      }
    }
  }

  /** Who is asking: the signed-in owner, one of this Jarvy's Bots, or no one (or someone to send to HTTPS first). */
  private async caller(request: IncomingMessage): Promise<Caller> {
    const { account, bots, connection } = this.services;
    const secure = isEncryptedRequest(request, Boolean(this.options.trustProxy));
    const token = cookie(request, sessionCookieName(account.instance, secure));
    const ip = clientIpFromIncoming(request, Boolean(this.options.trustProxy));
    if (token && account.authenticated(token, { ip })) {
      return { owner: true, sessionHash: account.sessionTokenHash(token) };
    }
    const bot = await bots.ports.caller(request.socket.remoteAddress ?? "");
    if (bot) return { bot };
    return redirectsToHttps(request, this.tls, () => connection.allowHttp()) ? "redirect" : null;
  }
  private isSameOrigin(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    if (!origin) return true;
    const secure = isEncryptedRequest(request, Boolean(this.options.trustProxy));
    try {
      const parsed = new URL(origin);
      return parsed.host === request.headers.host && parsed.protocol === (secure ? "https:" : "http:");
    } catch {
      return false;
    }
  }
  private async serve(hostPort: number, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const caller = await this.caller(request);
    if (caller === "redirect") { redirectToHttps(request, response); return; }
    if (!caller) {
      const ip = clientIpFromIncoming(request, Boolean(this.options.trustProxy));
      const retry = this.unauthLimiter.take(ip);
      if (retry > 0) {
        this.services.account.audit("rate_limited", ip, `PORT ${hostPort} ${request.method ?? "GET"}`);
        response.writeHead(429, { "Content-Type": "text/plain", "Retry-After": String(retry), "Cache-Control": "no-store" }).end("Too many requests");
        return;
      }
      this.page(request, response, "signin");
      return;
    }
    const method = (request.method ?? "GET").toUpperCase();
    if ("owner" in caller && method !== "GET" && method !== "HEAD" && !this.isSameOrigin(request)) {
      response.writeHead(403, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("Origin not allowed");
      return;
    }
    const target = await this.services.bots.ports.target(hostPort);
    if (target.kind !== "open") { this.page(request, response, target.kind); return; }
    this.services.bots.ports.forward(request, response, target, this.client(request), () => this.page(request, response, "unreachable"));
  }
  private async upgrade(hostPort: number, request: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    const refuse = (status: string, extra = "") => socket.end(`HTTP/1.1 ${status}\r\n${extra}Connection: close\r\nContent-Length: 0\r\n\r\n`);
    const caller = await this.caller(request);
    if (!caller || caller === "redirect") {
      const ip = clientIpFromIncoming(request, Boolean(this.options.trustProxy));
      const retry = this.unauthLimiter.take(ip);
      if (retry > 0) {
        this.services.account.audit("rate_limited", ip, `WS PORT ${hostPort}`);
        refuse("429 Too Many Requests", `Retry-After: ${retry}\r\n`);
        return;
      }
      refuse("401 Unauthorized");
      return;
    }
    if ("owner" in caller && !this.isSameOrigin(request)) {
      refuse("403 Forbidden");
      return;
    }
    const target = await this.services.bots.ports.target(hostPort);
    if (target.kind !== "open") { refuse(target.kind === "missing" ? "404 Not Found" : "503 Service Unavailable"); return; }
    if ("owner" in caller) {
      this.upgradedSockets.set(socket, caller.sessionHash);
      socket.once("close", () => this.upgradedSockets.delete(socket));
    }
    this.services.bots.ports.forwardUpgrade(request, socket, head, target, this.client(request), () => refuse("502 Bad Gateway"));
  }
  private client(request: IncomingMessage) { return { address: request.socket.remoteAddress ?? "", secure: encrypted(request) }; }
  private page(request: IncomingMessage, response: ServerResponse, kind: PortPage): void {
    if (response.headersSent) { response.destroy(); return; }
    const rawHost = request.headers.host ?? "";
    const host = SAFE_HOST_RE.test(rawHost) ? rawHost.replace(/:\d+$/, "") : "";
    const jarvyUrl = host ? `${encrypted(request) ? "https" : "http"}://${host}:${this.jarvyPort}/` : null;
    response.writeHead(STATUS[kind], { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", "Referrer-Policy": "no-referrer" });
    response.end(request.method === "HEAD" ? undefined : portPage(kind, request.headers["accept-language"], jarvyUrl));
  }
}
