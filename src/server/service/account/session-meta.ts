import { isIP } from "node:net";
import type { ActiveSessionInfo, SessionActivityState } from "../../../contract/security.js";
import type { StoredSessionRow } from "../../infra/storage/account-repository.js";
import { isLoopbackIp, isPrivateLanIp, normalizeIp } from "../../shared/net.js";

const ACTIVE_SESSION_WINDOW_MS = 5 * 60_000;
const RECENT_SESSION_WINDOW_MS = 60 * 60_000;

/** Formats stored session rows for SecuritySettings, sorting current session first then most recently active. */
export function formatActiveSessions(rows: StoredSessionRow[], currentHash: string | null, now = Date.now()): ActiveSessionInfo[] {
  const sessions: ActiveSessionInfo[] = rows.map(row => {
    const current = currentHash !== null && row.tokenHash === currentHash;
    const lastSeen = row.lastSeenAt || row.createdAt || now;
    const age = Math.max(0, now - lastSeen);
    const state: SessionActivityState = current || age <= ACTIVE_SESSION_WINDOW_MS
      ? "active"
      : age <= RECENT_SESSION_WINDOW_MS ? "recent" : "idle";
    return {
      id: row.id,
      current,
      loginIp: row.loginIp || "unknown",
      lastIp: row.lastIp || row.loginIp || "unknown",
      ipChanged: !!row.loginIp && !!row.lastIp && row.loginIp !== row.lastIp,
      location: row.location,
      clientLabel: describeClient(row.userAgent),
      userAgent: row.userAgent,
      host: row.host,
      authMethod: row.authMethod,
      createdAt: row.createdAt,
      lastSeenAt: lastSeen,
      expiresAt: row.expiresAt,
      state,
    };
  });
  return sessions.sort((a, b) => (a.current === b.current ? b.lastSeenAt - a.lastSeenAt : a.current ? -1 : 1));
}

/** Session client/UA parsing and non-blocking best-effort IP geolocation (A115). */

const GEO_CACHE_MAX = 512;
const GEO_CACHE_TTL_MS = 24 * 60 * 60_000;
const GEO_TIMEOUT_MS = 2500;

interface GeoCacheEntry {
  location: string | null;
  expiresAt: number;
}

const geoCache = new Map<string, GeoCacheEntry>();
const geoInFlight = new Map<string, Promise<string | null>>();

/** Concise human-readable client/device label parsed from HTTP User-Agent. */
export function describeClient(userAgent: string): string {
  const ua = userAgent.trim();
  if (!ua) return "Unknown client";
  if (/jarvy-desktop|electron\//i.test(ua)) {
    const os = detectOs(ua);
    return os ? `Jarvy Desktop · ${os}` : "Jarvy Desktop";
  }
  if (/^jarvy-client|^node$/i.test(ua) || /undici/i.test(ua)) return "Jarvy CLI / Node";
  if (/curl\//i.test(ua)) return "curl";

  let browser = "Browser";
  if (/edg\//i.test(ua)) browser = "Edge";
  else if (/opr\/|opera/i.test(ua)) browser = "Opera";
  else if (/chrome\/|crios\//i.test(ua)) browser = "Chrome";
  else if (/firefox\/|fxios\//i.test(ua)) browser = "Firefox";
  else if (/safari\//i.test(ua)) browser = "Safari";
  const os = detectOs(ua);
  return os ? `${browser} · ${os}` : browser;
}

function detectOs(ua: string): string {
  if (/iphone|ipad|ipod/i.test(ua)) return "iOS";
  if (/android/i.test(ua)) return "Android";
  if (/windows nt/i.test(ua)) return "Windows";
  if (/mac os x|macintosh/i.test(ua)) return "macOS";
  if (/linux|x11/i.test(ua)) return "Linux";
  return "";
}

function setGeoCache(ip: string, location: string | null): void {
  if (geoCache.size >= GEO_CACHE_MAX) {
    const oldest = geoCache.keys().next().value;
    if (oldest !== undefined) geoCache.delete(oldest);
  }
  geoCache.set(ip, { location, expiresAt: Date.now() + GEO_CACHE_TTL_MS });
}

interface IpWhoResponse {
  success?: boolean;
  country?: string;
  country_code?: string;
  region?: string;
  city?: string;
  connection?: { isp?: string; org?: string };
}

function formatGeoResult(data: IpWhoResponse): string | null {
  if (!data || data.success === false) return null;
  const parts: string[] = [];
  const city = data.city?.trim();
  const region = data.region?.trim();
  const country = data.country_code?.trim() || data.country?.trim();
  if (city) parts.push(city);
  if (region && region.toLowerCase() !== city?.toLowerCase()) parts.push(region);
  if (country) parts.push(country);
  const place = parts.join(", ");
  const isp = (data.connection?.isp || data.connection?.org || "").trim();
  if (place && isp) return `${place} · ${isp}`.slice(0, 140);
  return (place || isp || null)?.slice(0, 140) ?? null;
}

/** Resolves an IP address to a concise location string. Loopback/LAN IPs are resolved strictly locally; public IPs
 * use a cached, non-blocking HTTPS lookup that degrades silently to `null` when offline or disabled. */
export async function resolveIpLocation(rawIp: string): Promise<string | null> {
  const ip = normalizeIp(rawIp);
  if (!ip || ip === "unknown") return null;
  if (isLoopbackIp(ip)) return "Localhost";
  if (isPrivateLanIp(ip)) return "Local Network (LAN)";
  if (isIP(ip) === 0) return null;
  if (process.env.JARVY_DISABLE_GEOIP === "1" || process.env.NODE_ENV === "test") return null;

  const cached = geoCache.get(ip);
  if (cached && cached.expiresAt > Date.now()) return cached.location;

  const pending = geoInFlight.get(ip);
  if (pending) return pending;

  const lookup = (async () => {
    try {
      const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country,country_code,region,city,connection`, {
        signal: AbortSignal.timeout(GEO_TIMEOUT_MS),
        headers: { Accept: "application/json", "User-Agent": "Jarvy-Security-Session/1.0" },
      });
      if (!res.ok) {
        setGeoCache(ip, null);
        return null;
      }
      const json = await res.json() as IpWhoResponse;
      const formatted = formatGeoResult(json);
      setGeoCache(ip, formatted);
      return formatted;
    } catch {
      setGeoCache(ip, null);
      return null;
    } finally {
      geoInFlight.delete(ip);
    }
  })();

  geoInFlight.set(ip, lookup);
  return lookup;
}
