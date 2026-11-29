import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import type { ApiEnv } from "../context.js";
import { isEncryptedRequest } from "./rate-limit.js";

const appHeaders = secureHeaders({
  xFrameOptions: "DENY",
  referrerPolicy: "no-referrer",
  // Disable hono's unconditional HSTS default; HSTS is emitted explicitly only on TLS when plain HTTP is off (F10).
  strictTransportSecurity: false,
  contentSecurityPolicy: {
    defaultSrc: ["'self'"], connectSrc: ["'self'"], imgSrc: ["'self'", "data:"],
    styleSrc: ["'self'", "'unsafe-inline'"], scriptSrc: ["'self'"], baseUri: ["'none'"], frameAncestors: ["'none'"],
  },
});

/** Running an HTML attachment (A35): scripts and network loads are allowed, but
 * `sandbox` gives the document an opaque origin — no cookies, and API calls arrive anonymous with
 * Origin null. Only Jarvy itself may frame it. */
const sandboxHeaders = secureHeaders({
  xFrameOptions: false,
  referrerPolicy: "no-referrer",
  strictTransportSecurity: false,
  contentSecurityPolicy: {
    sandbox: ["allow-scripts"], defaultSrc: ["*", "data:", "blob:", "'unsafe-inline'", "'unsafe-eval'"],
    formAction: ["'none'"], frameAncestors: ["'self'"],
  },
});

export function createSecurityHeaders(
  allowHttp: () => boolean = () => true,
  trustProxy = false,
): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    let sandboxed = false;
    await appHeaders(c, async () => { await next(); sandboxed = !!c.get("sandboxedDocument"); });
    if (sandboxed) { await sandboxHeaders(c, async () => {}); c.res.headers.delete("X-Frame-Options"); }
    // Send HSTS on encrypted responses (direct TLS or trusted reverse proxy) whenever plain HTTP is disabled (A112/F10).
    if (isEncryptedRequest(c.env.incoming, trustProxy) && !allowHttp()) {
      c.res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
  };
}

export const headers: MiddlewareHandler<ApiEnv> = createSecurityHeaders();

export function createApiSecurity(trustProxy = false): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    c.header("Cache-Control", "no-store");
    const isMutation = c.req.method !== "GET" && c.req.method !== "HEAD";
    if (isMutation) {
      // Defense-in-depth against cross-site browser mutations (F15).
      const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
      if (fetchSite === "cross-site") {
        throw new HTTPException(403, { message: "Cross-site requests are not allowed" });
      }
      const origin = c.req.header("origin");
      if (origin) {
        const expectedProto = isEncryptedRequest(c.env.incoming, trustProxy) ? "https:" : "http:";
        let allowed = false;
        try {
          const parsed = new URL(origin);
          allowed = parsed.host === c.req.header("host") && parsed.protocol === expectedProto;
        } catch {
          /* Invalid origins are not trusted. */
        }
        if (!allowed) throw new HTTPException(403, { message: "Origin not allowed" });
      }
    }
    await next();
  };
}

export const apiSecurity: MiddlewareHandler<ApiEnv> = createApiSecurity(false);
