import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Zero-dependency RFC 6238 TOTP (SHA-1, 6 digits, 30s period), recovery codes, and ISO 18004 QR SVG generator (A112). */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // unambiguous chars (no 0/O/1/I)
const TOTP_PERIOD_S = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1; // accept +/- 1 step (90s total clock skew tolerance)

export function base32Encode(buf: Buffer): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  return out;
}

export function base32Decode(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, "");
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error("Invalid Base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** Generates a 160-bit random Base32-encoded TOTP secret. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function buildOtpAuthUri(issuer: string, account: string, secret: string): string {
  // Clamp percent-encoded account label by Unicode code points so long/emoji usernames stay within QR V10 capacity (271B, F15).
  const chars = Array.from(account);
  while (chars.length > 1 && encodeURIComponent(chars.join("")).length > 96) {
    chars.pop();
  }
  const safeAccount = chars.join("");
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(safeAccount)}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_S),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export function totpAt(secretBase32: string, step: number): string {
  const key = base32Decode(secretBase32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code = ((hmac[offset]! & 0x7f) << 24)
    | ((hmac[offset + 1]! & 0xff) << 16)
    | ((hmac[offset + 2]! & 0xff) << 8)
    | (hmac[offset + 3]! & 0xff);
  return String(code % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

/** Verifies a 6-digit TOTP code against `secretBase32`. Returns the matched time step (for replay protection), or null. */
export function verifyTotp(secretBase32: string, rawCode: string, nowMs = Date.now(), lastUsedStep = -1): number | null {
  const normalized = rawCode.replace(/[\s-]+/g, "");
  if (!/^\d{6}$/.test(normalized)) return null;
  const currentStep = Math.floor(nowMs / 1000 / TOTP_PERIOD_S);
  const candidateBuf = Buffer.from(normalized, "utf8");
  for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta++) {
    const step = currentStep + delta;
    if (step <= lastUsedStep) continue;
    const expectedBuf = Buffer.from(totpAt(secretBase32, step), "utf8");
    if (timingSafeEqual(candidateBuf, expectedBuf)) return step;
  }
  return null;
}

/** Generates 80-bit (16 Base32 chars) single-use recovery codes formatted as XXXX-XXXX-XXXX-XXXX (F7). */
export function generateRecoveryCodes(count = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = randomBytes(16);
    let raw = "";
    for (let j = 0; j < 16; j++) raw += RECOVERY_ALPHABET[bytes[j]! % RECOVERY_ALPHABET.length]!;
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashRecoveryCode(code: string): string {
  return createHash("sha256").update(`jarvy-recovery:${normalizeRecoveryCode(code)}`).digest("hex");
}

export { renderQrSvg } from "../../../contract/qr.js";
