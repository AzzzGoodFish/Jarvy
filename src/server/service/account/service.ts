import { timingSafeEqual } from "node:crypto";
import type {
  SecurityStatus,
  SessionAuthMethod,
  TotpEnableResponse,
  TotpSetupResponse,
} from "../../../contract/security.js";
import { hashSessionToken, type SessionCreateInput } from "../../infra/storage/account-repository.js";
import type { Store } from "../../infra/storage/store.js";
import { ChatError } from "../../shared/chat.js";
import { ConflictError, ValidationError } from "../../shared/errors.js";
import { normalizeIp } from "../../shared/net.js";
import { describeClient, formatActiveSessions, resolveIpLocation } from "./session-meta.js";
import { LoginThrottle } from "./throttle.js";
import {
  buildOtpAuthUri,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  renderQrSvg,
  verifyTotp,
} from "./totp.js";

const TOTP_SECRET_KEY = "account_totp_secret";
const TOTP_RECOVERY_KEY = "account_totp_recovery";
const TOTP_LAST_STEP_KEY = "account_totp_last_step";
const TOTP_AAD = "account:totp";
const TOTP_RECOVERY_AAD = "account:totp-recovery";
const RECOVERY_HMAC_CTX = "account:totp-recovery:v2";
const PENDING_SETUP_TTL_MS = 10 * 60_000;

export interface RuntimeSecurityFlags {
  tlsOnly: boolean;
  noWeb: boolean;
  apiGate: boolean;
  localWebPort: number | null;
  trustProxy: boolean;
}

export interface RequestMeta {
  ip: string;
  userAgent?: string;
  host?: string;
}

export type LoginResult =
  | { type: "success"; token: string; username: string }
  | { type: "invalid"; delayMs: number }
  | { type: "totp_required"; delayMs: number }
  | { type: "totp_invalid"; delayMs: number }
  | { type: "limited"; retryAfterSec: number };

type RevocationListener = (revokedTokenHashes: Set<string>) => void;

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** Account authentication, 3-tier anti-brute-force throttling, fail-closed TOTP 2FA, credential rotation,
 * rich session tracking with GeoIP, WebSocket revocation pub-sub, and security audit logging (A112/A115). */
export class AccountService {
  private pendingTotp: { secret: string; expiresAt: number } | null = null;
  private runtimeFlags: RuntimeSecurityFlags = { tlsOnly: false, noWeb: false, apiGate: false, localWebPort: null, trustProxy: false };
  private readonly revocationListeners = new Set<RevocationListener>();
  private readonly throttle: LoginThrottle;

  /** `instance` tells apart Jarvy data directories served from the same host (see the session cookie). */
  constructor(private readonly store: Store, readonly instance: string) {
    this.throttle = new LoginThrottle(store.security);
  }

  setRuntimeSecurityFlags(flags: Partial<RuntimeSecurityFlags>): void {
    this.runtimeFlags = { ...this.runtimeFlags, ...flags };
  }

  runtimeSecurityFlags(): RuntimeSecurityFlags {
    return { ...this.runtimeFlags };
  }

  /** Subscribes to session revocations so active WebSockets (terminals, published ports) close immediately (F6). */
  onSessionsRevoked(listener: RevocationListener): () => void {
    this.revocationListeners.add(listener);
    return () => { this.revocationListeners.delete(listener); };
  }

  private notifyRevoked(hashes: string[]): void {
    if (hashes.length === 0) return;
    const set = new Set(hashes);
    for (const listener of this.revocationListeners) {
      try { listener(set); } catch { /* Listener cleanup errors must not break auth flows. */ }
    }
  }

  /** Structured security event logger: persists to partitioned SQLite ring buffer and emits fail2ban-friendly stdout. */
  audit(kind: string, ip: string, detail = ""): void {
    const cleanIp = normalizeIp(ip);
    const safeDetail = detail.replace(/[\r\n]+/g, " ").trim();
    console.warn(`[security] kind=${kind} ip=${cleanIp}${safeDetail ? ` detail=${safeDetail}` : ""}`);
    try {
      this.store.security.recordEvent(kind, cleanIp, safeDetail);
    } catch {
      /* Avoid breaking request handling if DB is closing. */
    }
  }

  async login(username: unknown, password: unknown, meta: RequestMeta | string, totpCode?: unknown): Promise<LoginResult> {
    const reqMeta: RequestMeta = typeof meta === "string" ? { ip: meta } : meta;
    const ip = normalizeIp(reqMeta.ip);
    const now = Date.now();
    this.throttle.maybePrune(now);

    const retryAfterSec = this.throttle.checkLoginLocked(ip, now);
    if (retryAfterSec > 0) {
      this.audit("login_blocked", ip, `retry_after=${retryAfterSec}s`);
      return { type: "limited", retryAfterSec };
    }

    const credentialsValid = await this.store.account.verifyCredentialsAsync(username, password);
    if (!credentialsValid) {
      const delayMs = this.throttle.recordLoginFailure(ip, now);
      this.audit("login_failed", ip, "invalid credentials");
      return { type: "invalid", delayMs };
    }

    let authMethod: SessionAuthMethod = "password";
    if (this.totpEnabled()) {
      const code = typeof totpCode === "string" ? totpCode.trim() : "";
      if (!code) {
        const probeDelay = this.throttle.recordTotpPromptProbe(ip, now);
        this.audit("login_password_verified_totp_required", ip, "password matched; awaiting 2FA code");
        return { type: "totp_required", delayMs: probeDelay };
      }
      const second = this.verifySecondFactor(code, now, ip);
      if (!second.ok) {
        const delayMs = this.throttle.recordLoginFailure(ip, now);
        this.audit("totp_failed", ip, "invalid 2FA or recovery code");
        return { type: "totp_invalid", delayMs };
      }
      authMethod = second.method;
    }

    this.throttle.clearLogin(ip);
    const session = this.createTrackedSession({
      ip,
      ...(reqMeta.userAgent ? { userAgent: reqMeta.userAgent } : {}),
      ...(reqMeta.host ? { host: reqMeta.host } : {}),
      authMethod,
    });
    this.audit("login_success", ip, `${authMethod} client=${describeClient(reqMeta.userAgent ?? "")}`);
    return { type: "success", token: session.token, username: this.store.account.username()! };
  }

  authenticated(token: string | undefined, touch?: { ip?: string; userAgent?: string }): boolean {
    if (!this.store.account.authenticated(token)) return false;
    if (token && touch) {
      const cleanIp = touch.ip ? normalizeIp(touch.ip) : undefined;
      const touched = this.store.account.touchSession(token, {
        ...(cleanIp ? { ip: cleanIp } : {}),
        ...(touch.userAgent ? { userAgent: touch.userAgent } : {}),
      });
      if (touched?.ipChanged) {
        this.audit("session_ip_changed", touched.currentIp, `session=${touched.id.slice(0, 8)} from=${touched.previousIp}`);
        this.scheduleGeoLookup(touched.id, touched.currentIp);
      }
    }
    return true;
  }

  identity() { return { id: this.store.account.userMemberId(), username: this.store.account.username() }; }

  sessionTokenHash(token: string): string { return hashSessionToken(token); }

  logout(token: string, ip = "unknown"): void {
    const revokedHash = this.store.account.logout(token);
    if (revokedHash) {
      this.notifyRevoked([revokedHash]);
      this.audit("logout", ip, "session ended");
    }
  }

  /** Fail-closed: returns true whenever a TOTP secret row exists, even if master-key decryption fails (F2). */
  totpEnabled(): boolean {
    return this.store.settings.get(TOTP_SECRET_KEY) !== null;
  }

  /** False only if TOTP is enabled in SQLite but its sealed secret cannot be decrypted under the current master key. */
  totpHealthy(): boolean {
    return !this.totpEnabled() || this.openTotpSecret() !== null;
  }

  securityStatus(currentToken?: string): SecurityStatus {
    const currentHash = currentToken ? hashSessionToken(currentToken) : null;
    const sessions = formatActiveSessions(this.store.account.listSessions(), currentHash);
    return {
      username: this.store.account.username() ?? "",
      totpEnabled: this.totpEnabled(),
      totpHealthy: this.totpHealthy(),
      recoveryCodesRemaining: this.readRecoveryStore().hashes.length,
      activeSessions: sessions.length,
      sessions,
      tlsOnly: this.runtimeFlags.tlsOnly,
      noWeb: this.runtimeFlags.noWeb,
      apiGate: this.runtimeFlags.apiGate,
      localWebPort: this.runtimeFlags.localWebPort,
      trustProxy: this.runtimeFlags.trustProxy,
      recentEvents: this.store.security.recentEvents(50),
    };
  }

  beginTotpSetup(ip = "unknown"): TotpSetupResponse {
    if (this.totpEnabled()) {
      throw new ConflictError("Two-factor authentication is already enabled; disable it first");
    }
    const account = this.store.account.username() ?? "owner";
    const issuer = "Jarvy";
    const secret = generateTotpSecret();
    this.pendingTotp = { secret, expiresAt: Date.now() + PENDING_SETUP_TTL_MS };
    const otpauthUrl = buildOtpAuthUri(issuer, account, secret);
    this.audit("totp_setup_started", ip, "generated pending TOTP secret");
    return { secret, otpauthUrl, qrSvg: renderQrSvg(otpauthUrl), issuer, account };
  }

  async enableTotp(password: unknown, code: unknown, currentToken: string, ip: string): Promise<TotpEnableResponse> {
    if (this.totpEnabled()) throw new ConflictError("Two-factor authentication is already enabled");
    this.assertSecurityNotLocked(ip);
    if (!(await this.store.account.verifyPasswordAsync(password))) {
      await this.failSecurity(ip, "totp_setup_failed", "wrong password");
      throw new ValidationError("Current password is incorrect");
    }
    const pending = this.pendingTotp;
    if (!pending || pending.expiresAt < Date.now()) {
      this.pendingTotp = null;
      throw new ValidationError("2FA setup expired; start setup again");
    }
    const codeStr = typeof code === "string" ? code.trim() : "";
    const step = verifyTotp(pending.secret, codeStr);
    if (step === null) {
      await this.failSecurity(ip, "totp_setup_failed", "invalid verification code");
      throw new ValidationError("Invalid 6-digit verification code");
    }
    this.throttle.clearSecurity(ip);
    const recoveryCodes = generateRecoveryCodes(8);
    this.store.settings.set(TOTP_SECRET_KEY, this.store.cipher.seal(pending.secret, TOTP_AAD));
    this.saveRecoveryCodes(recoveryCodes);
    this.store.settings.set(TOTP_LAST_STEP_KEY, String(step));
    this.pendingTotp = null;
    const { revoked, tokenHashes } = this.store.account.revokeOtherSessions(currentToken);
    this.notifyRevoked(tokenHashes);
    this.audit("totp_enabled", ip, `2FA enabled with 8 recovery codes; revoked_others=${revoked}`);
    return { enabled: true, recoveryCodes };
  }

  async disableTotp(password: unknown, code: unknown, currentToken: string, ip: string): Promise<void> {
    if (!this.totpEnabled()) return;
    await this.verifySensitiveAuth(password, code, ip, "totp_disable_failed");
    this.clearTotp();
    const { revoked, tokenHashes } = this.store.account.revokeOtherSessions(currentToken);
    this.notifyRevoked(tokenHashes);
    this.audit("totp_disabled", ip, `2FA disabled; revoked_others=${revoked}`);
  }

  async regenerateRecoveryCodes(password: unknown, code: unknown, ip: string): Promise<{ recoveryCodes: string[] }> {
    if (!this.totpEnabled()) throw new ValidationError("2FA is not enabled");
    await this.verifySensitiveAuth(password, code, ip, "totp_recovery_failed");
    const recoveryCodes = generateRecoveryCodes(8);
    this.saveRecoveryCodes(recoveryCodes);
    this.audit("totp_recovery_rotated", ip, "regenerated 8 recovery codes");
    return { recoveryCodes };
  }

  async changePassword(
    currentPassword: unknown,
    newPassword: unknown,
    totpCode: unknown,
    currentToken: string,
    meta: RequestMeta,
  ): Promise<{ token: string; revokedOtherSessions: number }> {
    const ip = normalizeIp(meta.ip);
    const authMethod = await this.verifySensitiveAuth(currentPassword, totpCode, ip, "password_change_failed");
    await this.store.account.updatePasswordAsync(newPassword);
    const rotated = this.rotateAllSessions(currentToken, { ...meta, ip, authMethod });
    this.audit("password_changed", ip, `revoked_others=${rotated.revokedOtherSessions}`);
    return rotated;
  }

  async changeUsername(
    currentPassword: unknown,
    newUsername: unknown,
    totpCode: unknown,
    currentToken: string,
    meta: RequestMeta,
  ): Promise<{ username: string; token: string; revokedOtherSessions: number }> {
    const ip = normalizeIp(meta.ip);
    const authMethod = await this.verifySensitiveAuth(currentPassword, totpCode, ip, "username_change_failed");
    const previous = this.store.account.username() ?? "";
    const updated = this.store.account.updateUsername(newUsername);
    const rotated = this.rotateAllSessions(currentToken, { ...meta, ip, authMethod });
    this.audit("username_changed", ip, `changed=${previous !== updated}; revoked_others=${rotated.revokedOtherSessions}`);
    return { username: updated, ...rotated };
  }

  resetTotpFromCli(): boolean {
    const wasEnabled = this.totpEnabled();
    this.clearTotp();
    if (wasEnabled) this.audit("totp_reset_cli", "127.0.0.1", "2FA disabled via CLI");
    return wasEnabled;
  }

  async resetPasswordFromCli(newPassword: string, newUsername?: string): Promise<{ username: string; revokedSessions: number }> {
    if (newUsername !== undefined) this.store.account.updateUsername(newUsername);
    await this.store.account.updatePasswordAsync(newPassword);
    const { revoked, tokenHashes } = this.store.account.revokeAllSessions();
    this.notifyRevoked(tokenHashes);
    this.throttle.clearAll();
    const username = this.store.account.username() ?? "";
    this.audit("password_reset_cli", "127.0.0.1", `revoked_sessions=${revoked}`);
    return { username, revokedSessions: revoked };
  }

  unlockLoginFromCli(): number {
    const cleared = this.throttle.clearAll();
    this.audit("login_throttle_cleared_cli", "127.0.0.1", `cleared=${cleared}`);
    return cleared;
  }

  revokeSession(id: string, currentToken: string, ip: string): { revoked: boolean } {
    const currentHash = hashSessionToken(currentToken);
    const row = this.store.account.listSessions().find(s => s.id === id);
    if (!row) return { revoked: false };
    if (row.tokenHash === currentHash) throw new ValidationError("Use sign out to end your current session");
    const { revoked, tokenHash } = this.store.account.revokeSessionById(id);
    if (revoked && tokenHash) {
      this.notifyRevoked([tokenHash]);
      this.audit("session_revoked", ip, `session=${id.slice(0, 8)} target_ip=${row.lastIp || row.loginIp || "unknown"}`);
    }
    return { revoked };
  }

  revokeOtherSessions(keepToken: string, ip: string): { revoked: number } {
    const { revoked, tokenHashes } = this.store.account.revokeOtherSessions(keepToken);
    this.notifyRevoked(tokenHashes);
    this.audit("sessions_revoked", ip, `revoked=${revoked}`);
    return { revoked };
  }

  private async verifySensitiveAuth(
    password: unknown,
    totpCode: unknown,
    ip: string,
    failKind: string,
  ): Promise<SessionAuthMethod> {
    this.assertSecurityNotLocked(ip);
    if (!(await this.store.account.verifyPasswordAsync(password))) {
      await this.failSecurity(ip, failKind, "wrong password");
      throw new ValidationError("Current password is incorrect");
    }
    let authMethod: SessionAuthMethod = "password";
    if (this.totpEnabled()) {
      const codeStr = typeof totpCode === "string" ? totpCode.trim() : "";
      const second = this.verifySecondFactor(codeStr, Date.now(), ip);
      if (!second.ok) {
        await this.failSecurity(ip, failKind, "invalid 2FA code");
        throw new ValidationError("Invalid 2FA or recovery code");
      }
      authMethod = second.method;
    }
    this.throttle.clearSecurity(ip);
    return authMethod;
  }

  private assertSecurityNotLocked(ip: string): void {
    const retry = this.throttle.checkSecurityLocked(ip, Date.now());
    if (retry > 0) {
      this.audit("security_action_blocked", ip, `retry_after=${retry}s`);
      throw new ChatError(429, `Too many failed security verification attempts; try again in ${retry}s`);
    }
  }

  private async failSecurity(ip: string, kind: string, detail: string): Promise<void> {
    const delayMs = this.throttle.recordSecurityFailure(ip, Date.now());
    this.audit(kind, ip, detail);
    await delay(delayMs);
  }

  private createTrackedSession(input: SessionCreateInput): { id: string; token: string } {
    const created = this.store.account.createSession(input);
    this.notifyRevoked(created.evictedHashes);
    if (input.ip) this.scheduleGeoLookup(created.id, input.ip);
    return { id: created.id, token: created.token };
  }

  private rotateAllSessions(currentToken: string, meta: SessionCreateInput): { token: string; revokedOtherSessions: number } {
    const currentHash = hashSessionToken(currentToken);
    const { tokenHashes } = this.store.account.revokeAllSessions();
    const revokedOtherSessions = tokenHashes.filter(h => h !== currentHash).length;
    this.notifyRevoked(tokenHashes);
    const next = this.createTrackedSession(meta);
    return { token: next.token, revokedOtherSessions };
  }

  private scheduleGeoLookup(sessionId: string, ip: string): void {
    void resolveIpLocation(ip).then(location => {
      if (!location) return;
      try { this.store.account.updateSessionLocation(sessionId, location); } catch { /* DB may be closing */ }
    }).catch(() => {});
  }

  private clearTotp(): void {
    this.pendingTotp = null;
    this.store.settings.set(TOTP_SECRET_KEY, null);
    this.store.settings.set(TOTP_RECOVERY_KEY, null);
    this.store.settings.set(TOTP_LAST_STEP_KEY, null);
  }

  private openTotpSecret(): string | null {
    const sealed = this.store.settings.get(TOTP_SECRET_KEY);
    if (!sealed) return null;
    return this.store.cipher.open(sealed, TOTP_AAD);
  }

  private hashRecoveryV2(code: string): string {
    return this.store.cipher.hmac(RECOVERY_HMAC_CTX, normalizeRecoveryCode(code));
  }

  private saveRecoveryCodes(codes: string[]): void {
    const hashes = codes.map(code => this.hashRecoveryV2(code));
    this.store.settings.set(TOTP_RECOVERY_KEY, this.store.cipher.seal(JSON.stringify({ v: 2, hashes }), TOTP_RECOVERY_AAD));
  }

  private readRecoveryStore(): { version: 1 | 2; hashes: string[] } {
    const raw = this.store.settings.get(TOTP_RECOVERY_KEY);
    if (!raw) return { version: 2, hashes: [] };
    if (raw.startsWith("enc:v1:")) {
      const opened = this.store.cipher.open(raw, TOTP_RECOVERY_AAD);
      if (!opened) return { version: 2, hashes: [] };
      try {
        const parsed = JSON.parse(opened) as { hashes?: unknown };
        const hashes = Array.isArray(parsed.hashes) ? parsed.hashes.filter((v): v is string => typeof v === "string") : [];
        return { version: 2, hashes };
      } catch { return { version: 2, hashes: [] }; }
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      const hashes = Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
      return { version: 1, hashes };
    } catch { return { version: 1, hashes: [] }; }
  }

  private verifySecondFactor(code: string, nowMs: number, ip: string): { ok: true; method: "password+totp" | "password+recovery" } | { ok: false } {
    const secret = this.openTotpSecret();
    if (!secret) {
      this.audit("totp_decrypt_failed", ip, "TOTP secret exists but failed master-key decryption; failing closed");
      return { ok: false };
    }
    const lastStep = Number(this.store.settings.get(TOTP_LAST_STEP_KEY) ?? "-1");
    const step = verifyTotp(secret, code, nowMs, Number.isFinite(lastStep) ? lastStep : -1);
    if (step !== null) {
      this.store.settings.set(TOTP_LAST_STEP_KEY, String(step));
      return { ok: true, method: "password+totp" };
    }
    const store = this.readRecoveryStore();
    if (store.hashes.length === 0) return { ok: false };
    const candidate = store.version === 2 ? this.hashRecoveryV2(code) : hashRecoveryCode(code);
    let matchedIdx = -1;
    for (let i = 0; i < store.hashes.length; i++) {
      if (constantTimeHexEqual(store.hashes[i]!, candidate)) matchedIdx = i;
    }
    if (matchedIdx === -1) return { ok: false };
    const nextHashes = store.hashes.filter((_, idx) => idx !== matchedIdx);
    this.store.settings.set(
      TOTP_RECOVERY_KEY,
      store.version === 2
        ? this.store.cipher.seal(JSON.stringify({ v: 2, hashes: nextHashes }), TOTP_RECOVERY_AAD)
        : JSON.stringify(nextHashes),
    );
    this.audit("recovery_code_used", ip, `remaining=${nextHashes.length}`);
    return { ok: true, method: "password+recovery" };
  }
}
