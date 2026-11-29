import { createHash, randomBytes, randomUUID, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  evaluatePasswordStrength,
  PASSWORD_MAX_LENGTH,
  USERNAME_MAX_LENGTH,
  validateUsername,
  type SessionAuthMethod,
} from "../../../contract/security.js";
import { ConflictError, ValidationError } from "../../shared/errors.js";
import { transaction } from "./transaction.js";

export const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_IDLE_TIMEOUT_MS = 72 * 60 * 60 * 1000;
const SESSION_TOUCH_INTERVAL_MS = 60_000;
const MAX_CONCURRENT_SESSIONS = 20;

const SCRYPT_N = 32_768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const LEGACY_SCRYPT_N = 16_384;

export interface SessionCreateInput {
  ip?: string;
  userAgent?: string;
  host?: string;
  authMethod?: SessionAuthMethod;
  location?: string | null;
}

export interface StoredSessionRow {
  id: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  loginIp: string;
  lastIp: string;
  location: string | null;
  userAgent: string;
  host: string;
  authMethod: SessionAuthMethod;
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function scryptAsync(password: string, salt: Buffer, opts: { N: number; r: number; p: number; maxmem: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, SCRYPT_KEYLEN, opts, (err, derivedKey) => {
      if (err) reject(err); else resolve(derivedKey);
    });
  });
}

function formatScryptHash(derivedHex: string, n = SCRYPT_N, r = SCRYPT_R, p = SCRYPT_P): string {
  return `scrypt$${n}$${r}$${p}$${derivedHex}`;
}

function passwordHashSync(password: string, saltHex: string): string {
  const derived = scryptSync(password, Buffer.from(saltHex, "hex"), SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  });
  return formatScryptHash(derived.toString("hex"));
}

async function passwordHashAsync(password: string, saltHex: string): Promise<string> {
  const derived = await scryptAsync(password, Buffer.from(saltHex, "hex"), {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  });
  return formatScryptHash(derived.toString("hex"));
}

function parseStoredHash(stored: string): { n: number; r: number; p: number; digestHex: string; legacy: boolean } | null {
  if (stored.startsWith("scrypt$")) {
    const parts = stored.split("$");
    if (parts.length !== 5) return null;
    const n = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
    const digestHex = parts[4]!;
    if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || n < 16_384 || n > 1_048_576 || !/^[0-9a-f]{128}$/i.test(digestHex)) {
      return null;
    }
    return { n, r, p, digestHex, legacy: n < SCRYPT_N };
  }
  if (/^[0-9a-f]{128}$/i.test(stored)) {
    return { n: LEGACY_SCRYPT_N, r: 8, p: 1, digestHex: stored, legacy: true };
  }
  return null;
}

export function assertStrongPassword(password: unknown, username?: string | null): string {
  if (typeof password !== "string") throw new ValidationError("Password must be a string");
  const check = evaluatePasswordStrength(password, username);
  if (!check.valid) {
    if (check.issues.includes("too_short") || check.issues.includes("too_long")) {
      throw new ValidationError("Password must be 12-256 characters");
    }
    if (check.issues.includes("common")) {
      throw new ValidationError("Password is too common or repetitive; choose a stronger password");
    }
    if (check.issues.includes("contains_username")) {
      throw new ValidationError("Password cannot contain your username");
    }
    throw new ValidationError("Password must include at least 3 character types (uppercase, lowercase, numbers, symbols) or be a 16+ character passphrase");
  }
  return password;
}

function assertValidUsername(username: unknown): string {
  const res = validateUsername(username);
  if (!res.ok) throw new ValidationError(res.message);
  return res.username;
}

/** The one account (its name and password), its sign-in sessions, the owner's member id, and this installation's id. */
export class AccountRepository {
  constructor(private readonly db: DatabaseSync) {}

  /** Installation identity, not an account/connection ID. Pi requests it only for ChatGPT login. */
  installationDeviceId(): string {
    const row = this.db.prepare("SELECT device_id FROM installation WHERE id=1").get() as { device_id: string } | undefined;
    if (row) return row.device_id;
    const id = randomUUID();
    this.db.prepare("INSERT INTO installation(id,device_id) VALUES(1,?)").run(id);
    return id;
  }

  userMemberId(): string {
    const account = this.db.prepare("SELECT member_id AS id FROM account WHERE id=1").get() as { id: string } | undefined;
    return account?.id ?? (this.db.prepare("SELECT id FROM members WHERE kind='user' ORDER BY rowid LIMIT 1").get() as { id: string }).id;
  }

  isInitialized(): boolean { return !!this.db.prepare("SELECT 1 FROM account WHERE id=1").get(); }

  username(): string | null {
    return (this.db.prepare("SELECT username FROM account WHERE id=1").get() as { username: string } | undefined)?.username ?? null;
  }

  initialize(username: unknown, password: unknown): void {
    const name = assertValidUsername(username);
    const validPassword = assertStrongPassword(password, name);
    const salt = randomBytes(16).toString("hex");
    const digest = passwordHashSync(validPassword, salt);
    transaction(this.db, () => {
      if (this.isInitialized()) throw new ConflictError("Account is already initialized");
      this.db.prepare("INSERT INTO account(id,username,password_salt,password_hash,member_id) VALUES(1,?,?,?,?)").run(name, salt, digest, this.userMemberId());
    });
  }

  async verifyCredentialsAsync(username: unknown, password: unknown): Promise<boolean> {
    const row = this.db.prepare("SELECT username,password_salt,password_hash FROM account WHERE id=1").get() as
      { username: string; password_salt: string; password_hash: string } | undefined;
    if (!row || typeof username !== "string" || typeof password !== "string") return false;
    // Reject oversized inputs before KDF to prevent memory/CPU DoS (F12).
    if (username.length > USERNAME_MAX_LENGTH || password.length > PASSWORD_MAX_LENGTH) return false;
    const parsed = parseStoredHash(row.password_hash);
    if (!parsed) return false;
    const maxmem = Math.max(SCRYPT_MAXMEM, parsed.n * parsed.r * 256);
    const candidate = await scryptAsync(password, Buffer.from(row.password_salt, "hex"), { N: parsed.n, r: parsed.r, p: parsed.p, maxmem });
    const expected = Buffer.from(parsed.digestHex, "hex");
    const ok = candidate.length === expected.length && timingSafeEqual(candidate, expected) && username === row.username;
    if (ok && parsed.legacy) {
      // Transparently upgrade legacy lower-cost scrypt hashes on successful sign-in.
      const nextSalt = randomBytes(16).toString("hex");
      const nextHash = await passwordHashAsync(password, nextSalt);
      this.db.prepare("UPDATE account SET password_salt=?, password_hash=? WHERE id=1").run(nextSalt, nextHash);
    }
    return ok;
  }

  async verifyPasswordAsync(password: unknown): Promise<boolean> {
    const name = this.username();
    return name ? this.verifyCredentialsAsync(name, password) : false;
  }

  async updatePasswordAsync(newPassword: unknown): Promise<void> {
    const currentName = this.username();
    if (!currentName) throw new ValidationError("Account is not initialized");
    const valid = assertStrongPassword(newPassword, currentName);
    const salt = randomBytes(16).toString("hex");
    const digest = await passwordHashAsync(valid, salt);
    this.db.prepare("UPDATE account SET password_salt=?, password_hash=? WHERE id=1").run(salt, digest);
  }

  updateUsername(newUsername: unknown): string {
    const name = assertValidUsername(newUsername);
    const res = this.db.prepare("UPDATE account SET username=? WHERE id=1").run(name);
    if (Number(res.changes) === 0) throw new ValidationError("Account is not initialized");
    return name;
  }

  private pruneExpiredSessions(now = Date.now()): string[] {
    const idleCutoff = now - SESSION_IDLE_TIMEOUT_MS;
    const expired = this.db.prepare(
      "SELECT token_hash FROM auth_sessions WHERE expires_at<=? OR (last_seen_at>0 AND last_seen_at<?)",
    ).all(now, idleCutoff) as { token_hash: string }[];
    if (expired.length > 0) {
      this.db.prepare(
        "DELETE FROM auth_sessions WHERE expires_at<=? OR (last_seen_at>0 AND last_seen_at<?)",
      ).run(now, idleCutoff);
    }
    return expired.map(r => r.token_hash);
  }

  createSession(meta: SessionCreateInput = {}): { id: string; token: string; tokenHash: string; evictedHashes: string[] } {
    const now = Date.now();
    const evictedHashes = this.pruneExpiredSessions(now);
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const hash = hashSessionToken(token);
    const ip = (meta.ip ?? "").slice(0, 128);
    const ua = (meta.userAgent ?? "").slice(0, 256);
    const host = (meta.host ?? "").slice(0, 128);
    const authMethod: SessionAuthMethod = meta.authMethod ?? "password";
    const location = meta.location ?? null;

    this.db.prepare(
      `INSERT INTO auth_sessions(token_hash, expires_at, id, created_at, last_seen_at, login_ip, last_ip, location, user_agent, host, auth_method)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(hash, now + SESSION_LIFETIME_MS, id, now, now, ip, ip, location, ua, host, authMethod);

    const overflow = this.db.prepare(
      "SELECT token_hash FROM auth_sessions ORDER BY last_seen_at DESC, created_at DESC LIMIT -1 OFFSET ?",
    ).all(MAX_CONCURRENT_SESSIONS) as { token_hash: string }[];
    if (overflow.length > 0) {
      const del = this.db.prepare("DELETE FROM auth_sessions WHERE token_hash=?");
      for (const row of overflow) {
        del.run(row.token_hash);
        evictedHashes.push(row.token_hash);
      }
    }
    return { id, token, tokenHash: hash, evictedHashes };
  }

  updateSessionLocation(sessionId: string, location: string): void {
    this.db.prepare("UPDATE auth_sessions SET location=? WHERE id=?").run(location.slice(0, 160), sessionId);
  }

  activeSessionCount(): number {
    this.pruneExpiredSessions();
    return (this.db.prepare("SELECT COUNT(*) AS n FROM auth_sessions").get() as { n: number }).n;
  }

  listSessions(): StoredSessionRow[] {
    this.pruneExpiredSessions();
    return this.db.prepare(
      `SELECT id, token_hash AS tokenHash, created_at AS createdAt, last_seen_at AS lastSeenAt, expires_at AS expiresAt,
              login_ip AS loginIp, last_ip AS lastIp, location, user_agent AS userAgent, host, auth_method AS authMethod
       FROM auth_sessions
       ORDER BY last_seen_at DESC, created_at DESC`,
    ).all() as unknown as StoredSessionRow[];
  }

  revokeSessionById(id: string): { revoked: boolean; tokenHash: string | null } {
    const row = this.db.prepare("SELECT token_hash FROM auth_sessions WHERE id=?").get(id) as { token_hash: string } | undefined;
    if (!row) return { revoked: false, tokenHash: null };
    this.db.prepare("DELETE FROM auth_sessions WHERE id=?").run(id);
    return { revoked: true, tokenHash: row.token_hash };
  }

  revokeOtherSessions(keepToken: string): { revoked: number; tokenHashes: string[] } {
    const keepHash = hashSessionToken(keepToken);
    const rows = this.db.prepare("SELECT token_hash FROM auth_sessions WHERE token_hash!=?").all(keepHash) as { token_hash: string }[];
    if (rows.length === 0) return { revoked: 0, tokenHashes: [] };
    const res = this.db.prepare("DELETE FROM auth_sessions WHERE token_hash!=?").run(keepHash);
    return { revoked: Number(res.changes), tokenHashes: rows.map(r => r.token_hash) };
  }

  revokeAllSessions(): { revoked: number; tokenHashes: string[] } {
    const rows = this.db.prepare("SELECT token_hash FROM auth_sessions").all() as { token_hash: string }[];
    if (rows.length === 0) return { revoked: 0, tokenHashes: [] };
    const res = this.db.prepare("DELETE FROM auth_sessions").run();
    return { revoked: Number(res.changes), tokenHashes: rows.map(r => r.token_hash) };
  }

  authenticated(token: string | undefined): boolean {
    if (!token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return false;
    const now = Date.now();
    const idleCutoff = now - SESSION_IDLE_TIMEOUT_MS;
    const row = this.db.prepare(
      "SELECT 1 FROM auth_sessions WHERE token_hash=? AND expires_at>? AND (last_seen_at=0 OR last_seen_at>?)",
    ).get(hashSessionToken(token), now, idleCutoff);
    return !!row;
  }

  touchSession(token: string, meta: { ip?: string; userAgent?: string }): { id: string; ipChanged: boolean; previousIp: string; currentIp: string } | null {
    if (!token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return null;
    const hash = hashSessionToken(token);
    const row = this.db.prepare(
      "SELECT id, last_seen_at, login_ip, last_ip, user_agent FROM auth_sessions WHERE token_hash=?",
    ).get(hash) as { id: string; last_seen_at: number; login_ip: string; last_ip: string; user_agent: string } | undefined;
    if (!row) return null;
    const now = Date.now();
    const ip = (meta.ip ?? "").slice(0, 128);
    const ua = (meta.userAgent ?? "").slice(0, 256);
    const prevIp = row.last_ip || row.login_ip;
    const ipChanged = !!ip && !!prevIp && ip !== prevIp;
    const needsIpInit = !!ip && !row.login_ip;
    const needsUaInit = !!ua && !row.user_agent;
    const needsTouch = ipChanged || needsIpInit || needsUaInit || now - row.last_seen_at >= SESSION_TOUCH_INTERVAL_MS;
    if (needsTouch) {
      this.db.prepare(
        `UPDATE auth_sessions
         SET last_seen_at=?,
             login_ip=CASE WHEN login_ip='' THEN ? ELSE login_ip END,
             last_ip=CASE WHEN ? != '' THEN ? ELSE last_ip END,
             user_agent=CASE WHEN user_agent='' AND ? != '' THEN ? ELSE user_agent END
         WHERE token_hash=?`,
      ).run(now, ip, ip, ip, ua, ua, hash);
    }
    return { id: row.id, ipChanged, previousIp: prevIp, currentIp: ip || prevIp };
  }

  logout(token: string | undefined): string | null {
    if (!token) return null;
    const hash = hashSessionToken(token);
    const res = this.db.prepare("DELETE FROM auth_sessions WHERE token_hash=?").run(hash);
    return Number(res.changes) > 0 ? hash : null;
  }
}
