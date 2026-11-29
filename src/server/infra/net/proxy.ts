import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";

/** Where a request goes: direct TCP (`host:port`) or a custom tunnel socket (remote compute node ports, A108). */
export interface Upstream { host: string; port: number; connect?: () => Duplex }
/** What a forward keeps from the caller and the service: `cookie` decides each cookie the caller sends, `setCookie`
 * each one the service sets; `client` is the caller's address and whether it came over TLS, as X-Forwarded-*. */
export interface ForwardPolicy {
  cookie(name: string): boolean;
  setCookie(name: string): boolean;
  client: { address: string; secure: boolean };
}

// Headers about one connection, not the request: the proxy has its own connections on each side.
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authorization", "proxy-authenticate"]);

function cookies(header: string | undefined, keep: (name: string) => boolean): string | undefined {
  if (!header) return undefined;
  const kept = header.split(";").map(part => part.trim()).filter(part => part && keep(part.split("=")[0]!.trim()));
  return kept.length ? kept.join("; ") : undefined;
}
function requestHeaders(request: IncomingMessage, policy: ForwardPolicy, upgrade: boolean): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || name === "cookie" || name.startsWith("x-forwarded-")) continue;
    if (HOP.has(name) && !(upgrade && (name === "upgrade" || name === "connection"))) continue;
    headers[name] = value;
  }
  const cookie = cookies(request.headers.cookie, policy.cookie);
  if (cookie) headers.cookie = cookie;
  headers["x-forwarded-for"] = policy.client.address.replace(/^::ffff:/, "");
  headers["x-forwarded-proto"] = policy.client.secure ? "https" : "http";
  if (request.headers.host) headers["x-forwarded-host"] = request.headers.host;
  return headers;
}
function responseHeaders(headers: IncomingHttpHeaders, policy: ForwardPolicy): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP.has(name)) continue;
    if (name === "set-cookie") {
      const kept = (Array.isArray(value) ? value : [value]).filter(line => policy.setCookie(line.split("=")[0]!.trim()));
      if (kept.length) out[name] = kept;
      continue;
    }
    out[name] = value;
  }
  return out;
}

/** Forwards one HTTP request and streams the answer back. `failed` gets a connection error before anything was sent,
 * so the caller can answer instead; after that the response is cut off. */
export function forward(request: IncomingMessage, response: ServerResponse, upstream: Upstream, policy: ForwardPolicy, failed: (error: Error) => void): void {
  const outgoing = httpRequest({
    host: upstream.host,
    port: upstream.port,
    method: request.method,
    path: request.url,
    headers: requestHeaders(request, policy, false),
    ...(upstream.connect ? { createConnection: () => upstream.connect!() } : {}),
  }, incoming => {
    response.writeHead(incoming.statusCode ?? 502, incoming.statusMessage, responseHeaders(incoming.headers, policy));
    incoming.pipe(response);
    incoming.on("error", () => response.destroy());
  });
  outgoing.on("error", error => { if (response.headersSent) response.destroy(); else failed(error); });
  response.on("close", () => { if (!response.writableFinished) outgoing.destroy(); });
  request.pipe(outgoing);
}

const MAX_UPGRADE_HEADER_BYTES = 64 * 1024;
const HEADER_END = Buffer.from("\r\n\r\n");

/** Filters `Set-Cookie` lines in a raw HTTP/1.1 101 upgrade response header block so a preview app cannot
 * inject or overwrite Jarvy's host-scoped `jarvy_session_*` cookies via WebSocket handshake (P1 #11). */
export function filterUpgradeResponseHeaders(rawHeader: string, keepSetCookie: (name: string) => boolean): string {
  const lines = rawHeader.split("\r\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i > 0 && /^set-cookie\s*:/i.test(line)) {
      const value = line.slice(line.indexOf(":") + 1).trim();
      const name = value.split("=")[0]?.trim() ?? "";
      if (!keepSetCookie(name)) continue;
    }
    out.push(line);
  }
  return out.join("\r\n");
}

/** Forwards an upgrade (a WebSocket): filters `Set-Cookie` on the upstream 101 response before joining streams.
 * `failed` gets a connection error; the caller answers on the socket. */
export function forwardUpgrade(request: IncomingMessage, socket: Socket, head: Buffer, upstream: Upstream, policy: ForwardPolicy, failed: (error: Error) => void): void {
  const target = upstream.connect ? upstream.connect() : connect(upstream.port, upstream.host);
  let joined = false;
  target.once("connect", () => {
    joined = true;
    const headers = requestHeaders(request, policy, true);
    const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
    for (const [name, value] of Object.entries(headers)) for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
    target.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length) target.write(head);

    const chunks: Buffer[] = [];
    let buffered = 0;
    const onHeaderChunk = (chunk: Buffer) => {
      chunks.push(chunk);
      buffered += chunk.length;
      const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      const endIdx = combined.indexOf(HEADER_END);
      if (endIdx === -1) {
        if (buffered > MAX_UPGRADE_HEADER_BYTES) {
          target.off("data", onHeaderChunk);
          target.destroy();
          socket.destroy();
        }
        return;
      }
      target.off("data", onHeaderChunk);
      const rawHead = combined.subarray(0, endIdx).toString("latin1");
      const filtered = filterUpgradeResponseHeaders(rawHead, policy.setCookie);
      const remainder = combined.subarray(endIdx + HEADER_END.length);
      socket.write(`${filtered}\r\n\r\n`, "latin1");
      if (remainder.length) socket.write(remainder);
      socket.pipe(target);
      target.pipe(socket);
    };
    target.on("data", onHeaderChunk);
  });
  target.on("error", error => { if (joined) socket.destroy(); else failed(error); });
  socket.on("error", () => target.destroy());
  socket.on("close", () => target.destroy());
  target.on("close", () => socket.destroy());
}

/** Whether nothing listens on `port` at `host` now, found by listening there for a moment. */
export function portFree(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}
