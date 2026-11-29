import { isIP } from "node:net";

/** Canonical IP normalization, trusted-proxy checks, and IPv6 /64 rate-limit bucketing (A115). */

export function normalizeIp(address: string | undefined): string {
  const raw = (address ?? "").trim();
  if (!raw) return "unknown";
  // Strip zone index (e.g. %eth0) and IPv4-mapped IPv6 prefix case-insensitively.
  const withoutZone = raw.split("%")[0]!.trim();
  const mapped = withoutZone.replace(/^::ffff:/i, "");
  return mapped.toLowerCase();
}

export function isLoopbackIp(address: string | undefined): boolean {
  const ip = normalizeIp(address);
  return ip === "::1" || ip === "127.0.0.1" || ip.startsWith("127.");
}

export function isPrivateLanIp(address: string | undefined): boolean {
  const ip = normalizeIp(address);
  if (ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("169.254.")) return true;
  const m172 = /^172\.(\d+)\./.exec(ip);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  const mCgnat = /^100\.(\d+)\./.exec(ip);
  if (mCgnat) {
    const second = Number(mCgnat[1]);
    if (second >= 64 && second <= 127) return true;
  }
  return ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:");
}

export function isTrustedProxyPeer(address: string | undefined): boolean {
  const ip = normalizeIp(address);
  if (ip === "::1" || ip.startsWith("127.")) return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:");
}

function expandIpv6Hextets(ip: string): string[] | null {
  if (isIP(ip) !== 6) return null;
  // Handle embedded IPv4 suffix if any.
  let work = ip;
  const lastColon = work.lastIndexOf(":");
  if (lastColon !== -1 && work.includes(".")) {
    const v4 = work.slice(lastColon + 1);
    if (isIP(v4) !== 4) return null;
    const octets = v4.split(".").map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  return full.map(h => h.padStart(4, "0").toLowerCase());
}

/** Returns a rate-limit bucket key: exact IPv4 address, or canonical `/64` prefix for public IPv6 so attackers
 * cannot rotate through an IPv6 /64 allocation to bypass per-IP rate limits (F13). */
export function rateLimitBucketKey(address: string | undefined): string {
  const ip = normalizeIp(address);
  if (ip === "unknown" || isLoopbackIp(ip)) return ip;
  if (isIP(ip) === 6) {
    const hextets = expandIpv6Hextets(ip);
    if (hextets) return `${hextets.slice(0, 4).join(":")}::/64`;
  }
  return ip;
}
