import type { MiddlewareHandler } from "hono";
import type { ApiEnv, ApiServices } from "../context.js";
import { API_GATE_HEADER, verifyApiGateKey } from "../../service/account/gate.js";
import { clientIp, IpRateLimiter } from "./rate-limit.js";

const DEVICE_TOKEN_PATHS = new Set([
  "/api/devices/daemon",
  "/api/devices/node.mjs",
  "/api/devices/connector.mjs",
  "/api/devices/agent",
  "/api/devices/install.sh",
  "/api/devices/install-node.sh",
  "/api/devices/install.ps1",
  "/api/system/update",
]);

const PAIRING_TOKEN_PATHS = new Set([
  "/api/connection/root.crt",
  "/api/devices/node.mjs",
  "/api/devices/connector.mjs",
  "/api/devices/agent",
  "/api/devices/install.sh",
  "/api/devices/install-node.sh",
  "/api/devices/install.ps1",
  "/api/devices/enroll",
]);

/** Stealth API Gate middleware (A117): hides the entire public HTTP surface (including `/`, `/api/login`, and
 * `/api/connection/root.crt`) behind a bare `404 Not Found` unless the caller presents `X-Jarvy-Gate` (or an
 * already-registered `Device` token / active one-time pairing token on device-scoped endpoints). */
export function createApiGateMiddleware(
  services: Pick<ApiServices, "account" | "bots">,
  expectedKey: string | null,
  trustProxy: boolean,
): MiddlewareHandler<ApiEnv> {
  if (!expectedKey) return async (_c, next) => { await next(); };
  const auditLimiter = new IpRateLimiter({ maxPerWindow: 30, windowMs: 60_000, burst: 15 });

  return async (c, next) => {
    if (verifyApiGateKey(c.req.header(API_GATE_HEADER), expectedKey)) {
      await next();
      return;
    }
    const path = c.req.path;
    const ip = clientIp(c, trustProxy);

    // Keep already-paired compute nodes & agents working seamlessly via their 256-bit Device token.
    if (DEVICE_TOKEN_PATHS.has(path)) {
      const deviceToken = /^Device\s+(\S+)$/.exec(c.req.header("authorization") ?? "")?.[1];
      if (deviceToken && services.bots.devices.hasDeviceToken(deviceToken)) {
        await next();
        return;
      }
    }

    // Keep one-time pairing enrollment working via active pairing token header/query.
    if (PAIRING_TOKEN_PATHS.has(path)) {
      const pairingToken = c.req.header("x-pairing-token") ?? c.req.query("token");
      if (pairingToken && services.bots.devices.hasValidPairingToken(pairingToken, ip)) {
        await next();
        return;
      }
    }

    // Allow OAuth provider redirects only when a non-empty state param is present.
    if (path === "/api/connectors/oauth/callback" && c.req.query("state")) {
      await next();
      return;
    }

    // Rate-limit audit writes so internet scanners cannot spam logs, while still feeding fail2ban.
    if (auditLimiter.take(ip) === 0) {
      services.account.audit("gate_denied", ip, `${c.req.method} ${path}`);
    }
    return c.text("Not Found", 404, { "Cache-Control": "no-store" });
  };
}
