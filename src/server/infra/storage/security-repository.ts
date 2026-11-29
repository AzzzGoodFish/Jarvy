import type { DatabaseSync } from "node:sqlite";
import type { SecurityAuditEvent } from "../../../contract/security.js";

export interface ThrottleRow {
  key: string;
  attempts: number;
  lockedUntil: number;
  updatedAt: number;
}

const MAX_THROTTLE_KEYS = 2000;
const MAX_CRITICAL_EVENTS = 500;
const MAX_NOISY_EVENTS = 200;

const NOISY_EVENT_KINDS = [
  "rate_limited",
  "download_denied",
  "gate_denied",
  "ws_auth_failed",
  "ws_rate_limited",
  "ws_auth_blocked",
] as const;
const NOISY_SQL_LIST = NOISY_EVENT_KINDS.map(k => `'${k}'`).join(",");

/** Persistence for login throttling and partitioned security audit events (A112/A115). */
export class SecurityRepository {
  constructor(private readonly db: DatabaseSync) {}

  getThrottle(key: string): ThrottleRow | null {
    const row = this.db.prepare(
      "SELECT key, attempts, locked_until AS lockedUntil, updated_at AS updatedAt FROM login_throttle WHERE key=?",
    ).get(key) as ThrottleRow | undefined;
    return row ?? null;
  }

  setThrottle(row: ThrottleRow): void {
    this.db.prepare(
      `INSERT INTO login_throttle(key, attempts, locked_until, updated_at) VALUES(?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET attempts=excluded.attempts, locked_until=excluded.locked_until, updated_at=excluded.updated_at`,
    ).run(row.key, row.attempts, row.lockedUntil, row.updatedAt);
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM login_throttle").get() as { n: number }).n;
    if (count > MAX_THROTTLE_KEYS) {
      this.db.prepare(
        "DELETE FROM login_throttle WHERE key != 'global' AND key IN (SELECT key FROM login_throttle WHERE key != 'global' ORDER BY updated_at ASC LIMIT ?)",
      ).run(count - MAX_THROTTLE_KEYS + 100);
    }
  }

  deleteThrottle(key: string): void {
    this.db.prepare("DELETE FROM login_throttle WHERE key=?").run(key);
  }

  clearAllThrottles(): number {
    return Number(this.db.prepare("DELETE FROM login_throttle").run().changes);
  }

  pruneStaleThrottle(olderThanMs: number): void {
    this.db.prepare("DELETE FROM login_throttle WHERE updated_at < ? AND locked_until < ?").run(olderThanMs, Date.now());
  }

  recordEvent(kind: string, ip: string, detail: string): SecurityAuditEvent {
    const at = Date.now();
    const safeKind = kind.slice(0, 64);
    const safeIp = ip.slice(0, 128);
    const safeDetail = detail.slice(0, 500);
    const result = this.db.prepare(
      "INSERT INTO security_events(at, kind, ip, detail) VALUES(?,?,?,?)",
    ).run(at, safeKind, safeIp, safeDetail);
    const id = Number(result.lastInsertRowid);

    // Partition ring-buffer retention so unauthenticated probe floods cannot erase critical auth audit history (F11).
    const isNoisy = (NOISY_EVENT_KINDS as readonly string[]).includes(safeKind);
    if (isNoisy) {
      const count = (this.db.prepare(`SELECT COUNT(*) AS n FROM security_events WHERE kind IN (${NOISY_SQL_LIST})`).get() as { n: number }).n;
      if (count > MAX_NOISY_EVENTS + 40) {
        this.db.prepare(
          `DELETE FROM security_events WHERE kind IN (${NOISY_SQL_LIST})
             AND id NOT IN (SELECT id FROM security_events WHERE kind IN (${NOISY_SQL_LIST}) ORDER BY id DESC LIMIT ?)`,
        ).run(MAX_NOISY_EVENTS);
      }
    } else {
      const count = (this.db.prepare(`SELECT COUNT(*) AS n FROM security_events WHERE kind NOT IN (${NOISY_SQL_LIST})`).get() as { n: number }).n;
      if (count > MAX_CRITICAL_EVENTS + 40) {
        this.db.prepare(
          `DELETE FROM security_events WHERE kind NOT IN (${NOISY_SQL_LIST})
             AND id NOT IN (SELECT id FROM security_events WHERE kind NOT IN (${NOISY_SQL_LIST}) ORDER BY id DESC LIMIT ?)`,
        ).run(MAX_CRITICAL_EVENTS);
      }
    }
    return { id, at, kind: safeKind, ip: safeIp, detail: safeDetail };
  }

  recentEvents(limit = 50): SecurityAuditEvent[] {
    const cap = Math.max(1, Math.min(MAX_CRITICAL_EVENTS, limit));
    return this.db.prepare(
      "SELECT id, at, kind, ip, detail FROM security_events ORDER BY id DESC LIMIT ?",
    ).all(cap) as unknown as SecurityAuditEvent[];
  }
}
