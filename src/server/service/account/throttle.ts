import type { SecurityRepository } from "../../infra/storage/security-repository.js";
import { isLoopbackIp, rateLimitBucketKey } from "../../shared/net.js";

/** Persistent 3-tier anti-brute-force throttling with 24h decay window measured from max(updatedAt, lockedUntil)
 * so hard/severe lockouts are genuinely reachable, while exempting loopback from global spray lockouts (F3/F5/F9). */

const IP_SOFT_LIMIT = 6;
const IP_HARD_LIMIT = 12;
const IP_SEVERE_LIMIT = 20;
const GLOBAL_SOFT_LIMIT = 20;
const GLOBAL_HARD_LIMIT = 40;
const GLOBAL_SEVERE_LIMIT = 80;
const SECURITY_SOFT_LIMIT = 5;
const SECURITY_HARD_LIMIT = 10;

export const SOFT_LOCK_MS = 15 * 60_000;
export const HARD_LOCK_MS = 60 * 60_000;
export const SEVERE_LOCK_MS = 24 * 60 * 60_000;
export const WINDOW_RESET_MS = 24 * 60 * 60_000;

export class LoginThrottle {
  private lastPruneAt = 0;

  constructor(private readonly repo: SecurityRepository) {}

  maybePrune(now: number): void {
    if (now - this.lastPruneAt < 10 * 60_000) return;
    this.lastPruneAt = now;
    try { this.repo.pruneStaleThrottle(now - WINDOW_RESET_MS); } catch { /* ignore */ }
  }

  checkLoginLocked(ip: string, now: number): number {
    const bucket = rateLimitBucketKey(ip);
    const keys = isLoopbackIp(ip) ? [`ip:${bucket}`] : [`ip:${bucket}`, "global"];
    return this.checkKeysLocked(keys, now);
  }

  recordLoginFailure(ip: string, now: number): number {
    const bucket = rateLimitBucketKey(ip);
    const ipAttempts = this.bump(`ip:${bucket}`, now, [
      [IP_SOFT_LIMIT, SOFT_LOCK_MS],
      [IP_HARD_LIMIT, HARD_LOCK_MS],
      [IP_SEVERE_LIMIT, SEVERE_LOCK_MS],
    ]);
    if (!isLoopbackIp(ip)) {
      this.bump("global", now, [
        [GLOBAL_SOFT_LIMIT, SOFT_LOCK_MS],
        [GLOBAL_HARD_LIMIT, HARD_LOCK_MS],
        [GLOBAL_SEVERE_LIMIT, SEVERE_LOCK_MS],
      ]);
    }
    return this.tarpitMs(ipAttempts);
  }

  recordTotpPromptProbe(ip: string, now: number): number {
    const bucket = rateLimitBucketKey(ip);
    const key = `totp-probe:${bucket}`;
    const existing = this.repo.getThrottle(key);
    const stale = !existing || now - existing.updatedAt > SOFT_LOCK_MS;
    const attempts = stale ? 1 : existing.attempts + 1;
    this.repo.setThrottle({ key, attempts, lockedUntil: 0, updatedAt: now });
    // First 2 probes support normal two-step login UX; repeated password-only probes incur failure throttle + tarpit.
    if (attempts > 2) return this.recordLoginFailure(ip, now);
    return 0;
  }

  clearLogin(ip: string): void {
    const bucket = rateLimitBucketKey(ip);
    this.repo.deleteThrottle(`ip:${bucket}`);
    this.repo.deleteThrottle(`totp-probe:${bucket}`);
    if (!isLoopbackIp(ip)) this.repo.deleteThrottle("global");
  }

  checkSecurityLocked(ip: string, now: number): number {
    return this.checkKeysLocked([`security:${rateLimitBucketKey(ip)}`], now);
  }

  recordSecurityFailure(ip: string, now: number): number {
    const attempts = this.bump(`security:${rateLimitBucketKey(ip)}`, now, [
      [SECURITY_SOFT_LIMIT, SOFT_LOCK_MS],
      [SECURITY_HARD_LIMIT, HARD_LOCK_MS],
    ]);
    return this.tarpitMs(attempts);
  }

  clearSecurity(ip: string): void {
    this.repo.deleteThrottle(`security:${rateLimitBucketKey(ip)}`);
  }

  clearAll(): number {
    return this.repo.clearAllThrottles();
  }

  private checkKeysLocked(keys: string[], now: number): number {
    let maxUntil = 0;
    for (const key of keys) {
      const row = this.repo.getThrottle(key);
      if (!row) continue;
      if (row.lockedUntil > now) maxUntil = Math.max(maxUntil, row.lockedUntil);
      else if (now - Math.max(row.updatedAt, row.lockedUntil) > WINDOW_RESET_MS) this.repo.deleteThrottle(key);
    }
    return maxUntil > now ? Math.max(1, Math.ceil((maxUntil - now) / 1000)) : 0;
  }

  private bump(key: string, now: number, tiers: readonly [number, number][]): number {
    const existing = this.repo.getThrottle(key);
    const stale = !existing || (existing.lockedUntil <= now && now - Math.max(existing.updatedAt, existing.lockedUntil) > WINDOW_RESET_MS);
    const attempts = stale ? 1 : existing.attempts + 1;
    let lockedUntil = stale ? 0 : existing.lockedUntil;
    for (const [limit, lockMs] of tiers) {
      if (attempts >= limit) lockedUntil = Math.max(lockedUntil, now + lockMs);
    }
    this.repo.setThrottle({ key, attempts, lockedUntil, updatedAt: now });
    return attempts;
  }

  private tarpitMs(attempts: number): number {
    return Math.min(4000, 250 * 2 ** Math.min(4, Math.max(0, attempts - 1)));
  }
}
