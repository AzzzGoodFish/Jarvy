/** Public security hardening, TOTP 2FA, credential policy, session telemetry, and audit log contracts (A112). */

export interface SecurityAuditEvent {
  id: number;
  at: number;
  kind: string;
  ip: string;
  detail: string;
}

export type SessionAuthMethod = "password" | "password+totp" | "password+recovery";
export type SessionActivityState = "active" | "recent" | "idle";

export interface ActiveSessionInfo {
  id: string;
  current: boolean;
  loginIp: string;
  lastIp: string;
  ipChanged: boolean;
  location: string | null;
  clientLabel: string;
  userAgent: string;
  host: string;
  authMethod: SessionAuthMethod;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  state: SessionActivityState;
}

export interface SecurityStatus {
  username: string;
  totpEnabled: boolean;
  totpHealthy: boolean;
  recoveryCodesRemaining: number;
  activeSessions: number;
  sessions: ActiveSessionInfo[];
  tlsOnly: boolean;
  noWeb: boolean;
  apiGate: boolean;
  localWebPort: number | null;
  trustProxy: boolean;
  recentEvents: SecurityAuditEvent[];
}

export interface TotpSetupResponse {
  secret: string;
  otpauthUrl: string;
  qrSvg: string;
  issuer: string;
  account: string;
}

export interface TotpEnableResponse {
  enabled: true;
  recoveryCodes: string[];
}

export interface ChangePasswordResponse {
  ok: true;
  revokedOtherSessions: number;
}

export interface ChangeUsernameResponse {
  username: string;
  revokedOtherSessions: number;
}

export type PasswordStrengthLevel = "weak" | "fair" | "strong";
export type PasswordIssueCode = "too_short" | "too_long" | "common" | "contains_username" | "low_variety";

export interface PasswordCheckResult {
  valid: boolean;
  level: PasswordStrengthLevel;
  score: number;
  issues: PasswordIssueCode[];
}

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 64;

const COMMON_WEAK_PASSWORDS = new Set([
  "123456789012", "1234567890123", "12345678901234", "1234567890123456",
  "password1234", "password12345", "password123!", "qwertyuiop12", "qwerty123456",
  "admin1234567", "administrator", "iloveyou1234", "welcome12345", "letmein12345",
  "jarvy1234567", "jarvyadmin12", "changeme1234", "000000000000", "111111111111",
  "aaaaaaaaaaaa", "abcdef123456", "abc123456789", "passw0rd1234", "p@ssw0rd1234",
]);

function hasRepeatedRun(value: string): boolean {
  return /^(.)\1{7,}$/.test(value) || /^(.{1,3})\1{4,}$/.test(value);
}

/** Shared client/server password policy & strength evaluator. Requires >= 12 chars (<= 256), rejects common weak
 * passwords and username inclusion, and requires >= 3 character classes (or >= 16-char passphrase with >= 2 classes). */
export function evaluatePasswordStrength(password: string, username?: string | null): PasswordCheckResult {
  const issues: PasswordIssueCode[] = [];
  if (password.length < PASSWORD_MIN_LENGTH) issues.push("too_short");
  if (password.length > PASSWORD_MAX_LENGTH) issues.push("too_long");

  const lower = password.toLowerCase();
  if (COMMON_WEAK_PASSWORDS.has(lower) || hasRepeatedRun(password)) issues.push("common");

  const cleanUser = (username ?? "").trim().toLowerCase();
  if (cleanUser.length >= 3 && lower.includes(cleanUser)) issues.push("contains_username");

  const classes =
    (/[a-z]/.test(password) ? 1 : 0) +
    (/[A-Z]/.test(password) ? 1 : 0) +
    (/\d/.test(password) ? 1 : 0) +
    (/[^a-zA-Z0-9]/.test(password) ? 1 : 0);

  const passphraseOk = password.length >= 16 && classes >= 2;
  if (classes < 3 && !passphraseOk) issues.push("low_variety");

  const valid = issues.length === 0;
  let score = 0;
  if (password.length >= PASSWORD_MIN_LENGTH) score++;
  if (password.length >= 16) score++;
  if (classes >= 3) score++;
  if (classes === 4 || password.length >= 20) score++;
  if (!valid) score = Math.min(score, 1);

  const level: PasswordStrengthLevel = !valid || score <= 1 ? "weak" : score <= 2 ? "fair" : "strong";
  return { valid, level, score, issues };
}

/** Validates a new/changed username (3-64 chars, no whitespace or control characters). */
export function validateUsername(value: unknown): { ok: true; username: string } | { ok: false; message: string } {
  if (typeof value !== "string") return { ok: false, message: "Username must be a string" };
  const trimmed = value.trim();
  if (trimmed.length < USERNAME_MIN_LENGTH || trimmed.length > USERNAME_MAX_LENGTH) {
    return { ok: false, message: `Username must be ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters` };
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 32 || code === 127) {
      return { ok: false, message: "Username cannot contain spaces or control characters" };
    }
  }
  return { ok: true, username: trimmed };
}
