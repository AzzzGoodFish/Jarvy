import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { isTrustedProxyPeer, normalizeIp, rateLimitBucketKey } from "../../shared/net.js";
import type { ApiEnv } from "../context.js";

export { normalizeIp, rateLimitBucketKey };

/** Extracts the true client IP, honoring `X-Forwarded-For` / `X-Real-IP` ONLY when `trustProxy` is explicitly enabled
 * and the direct socket peer is loopback or private RFC1918 LAN. Walks `X-Forwarded-For` from right to left so a
 * spoofed leftmost header cannot bypass IP rate limits or poison audit/fail2ban logs (A112/F4). */
export function clientIpFromIncoming(req: IncomingMessage, trustProxy: boolean): string {
  const peer = normalizeIp(req.socket.remoteAddress);
  if (!trustProxy || !isTrustedProxyPeer(peer)) return peer;

  const rawXff = req.headers["x-forwarded-for"];
  const xffText = Array.isArray(rawXff) ? rawXff.join(",") : rawXff;
  if (xffText) {
    const hops = xffText
      .split(",")
      .map(part => normalizeIp(part))
      .filter(ip => isIP(ip) !== 0);
    // Walk right-to-left: skip trusted internal proxy hops, return the rightmost untrusted client hop.
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!isTrustedProxyPeer(hops[i]!)) return hops[i]!;
    }
    if (hops.length > 0) return hops[0]!;
  }

  const realIp = req.headers["x-real-ip"];
  const singleReal = normalizeIp(Array.isArray(realIp) ? realIp[0] : realIp);
  if (isIP(singleReal) !== 0) return singleReal;
  return peer;
}

/** True when the client connection is TLS directly OR terminated by a trusted reverse proxy (`X-Forwarded-Proto: https`). */
export function isEncryptedRequest(req: IncomingMessage, trustProxy: boolean): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  if (!trustProxy) return false;
  const peer = normalizeIp(req.socket.remoteAddress);
  if (!isTrustedProxyPeer(peer)) return false;
  const proto = req.headers["x-forwarded-proto"];
  const first = (Array.isArray(proto) ? proto[0] : proto)?.split(",")[0]?.trim().toLowerCase();
  return first === "https";
}

export function clientIp(c: Context<ApiEnv>, trustProxy: boolean): string {
  return clientIpFromIncoming(c.env.incoming, trustProxy);
}

interface Bucket {
  tokens: number;
  lastRefill: number;
}

/** Bounded in-memory token-bucket rate limiter per IP (or IPv6 /64 prefix) (A112/A115). */
export class IpRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxEntries: number;
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(options: { maxPerWindow: number; windowMs: number; burst?: number; maxEntries?: number }) {
    this.capacity = options.burst ?? options.maxPerWindow;
    this.refillPerMs = options.maxPerWindow / options.windowMs;
    this.maxEntries = options.maxEntries ?? 10_000;
  }

  /** Consumes 1 token for `key`. Returns `0` if allowed, or retry-after seconds if rate-limited. */
  take(rawKey: string, now = Date.now()): number {
    const key = rateLimitBucketKey(rawKey);
    let bucket = this.buckets.get(key);
    if (bucket) {
      const elapsed = Math.max(0, now - bucket.lastRefill);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerMs);
      bucket.lastRefill = now;
      // Refresh LRU insertion order.
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    } else {
      if (this.buckets.size >= this.maxEntries) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      bucket = { tokens: this.capacity, lastRefill: now };
      this.buckets.set(key, bucket);
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    const missing = 1 - bucket.tokens;
    return Math.max(1, Math.ceil(missing / this.refillPerMs / 1000));
  }
}

export function rateLimitMiddleware(
  limiter: IpRateLimiter,
  trustProxy: () => boolean,
  onLimited?: (ip: string, path: string) => void,
): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const ip = clientIp(c, trustProxy());
    const retryAfter = limiter.take(ip);
    if (retryAfter > 0) {
      c.header("Retry-After", String(retryAfter));
      onLimited?.(ip, c.req.path);
      throw new HTTPException(429, { message: "Too many requests; try again later" });
    }
    await next();
  };
}
