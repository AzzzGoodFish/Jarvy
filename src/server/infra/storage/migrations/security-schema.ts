import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { migration } from "../transaction.js";

/** v37 (A112): persistent dual-layer login throttling (survives restarts) and structured security audit events.
 * v38 (A115): rich session metadata (id, IPs, GeoIP location, user agent, host, auth method, activity timestamps). */
export function migrateSecurity(db: DatabaseSync): void {
  migration(db, 37, () => {
    db.exec(`
      CREATE TABLE login_throttle(
        key TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL,
        locked_until INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX login_throttle_updated ON login_throttle(updated_at);
      CREATE TABLE security_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        ip TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE INDEX security_events_at ON security_events(at DESC);
    `);
  });

  migration(db, 38, () => {
    db.exec(`
      ALTER TABLE auth_sessions ADD COLUMN id TEXT NOT NULL DEFAULT '';
      ALTER TABLE auth_sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE auth_sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE auth_sessions ADD COLUMN login_ip TEXT NOT NULL DEFAULT '';
      ALTER TABLE auth_sessions ADD COLUMN last_ip TEXT NOT NULL DEFAULT '';
      ALTER TABLE auth_sessions ADD COLUMN location TEXT;
      ALTER TABLE auth_sessions ADD COLUMN user_agent TEXT NOT NULL DEFAULT '';
      ALTER TABLE auth_sessions ADD COLUMN host TEXT NOT NULL DEFAULT '';
      ALTER TABLE auth_sessions ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'password';
    `);
    const existing = db.prepare("SELECT token_hash, expires_at FROM auth_sessions").all() as { token_hash: string; expires_at: number }[];
    const now = Date.now();
    const update = db.prepare("UPDATE auth_sessions SET id=?, created_at=?, last_seen_at=? WHERE token_hash=?");
    for (const row of existing) {
      const createdAt = Math.min(now, Math.max(0, row.expires_at - 7 * 24 * 60 * 60 * 1000));
      update.run(randomUUID(), createdAt, now, row.token_hash);
    }
    db.exec("CREATE INDEX auth_sessions_id ON auth_sessions(id);");
  });
}
