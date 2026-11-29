import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Cryptographic Stealth API Gate key management (A117).
 * When enabled on a public listener (`--api-gate` / `JARVY_API_GATE_KEY`), unauthenticated scanners without the
 * `X-Jarvy-Gate` header receive bare `404 Not Found` on all routes including `/api/login` and `/api/connection/root.crt`. */

export const API_GATE_HEADER = "x-jarvy-gate";
export const API_GATE_PREFIX = "jvy_gate_";
export const API_GATE_FILENAME = "api-gate.key";

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

export function generateApiGateKey(): string {
  return `${API_GATE_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function apiGateKeyPath(dataDir: string): string {
  return join(dataDir, API_GATE_FILENAME);
}

/** Loads `<dataDir>/api-gate.key` or creates a fresh 256-bit key with mode `0o600`. */
export function loadOrCreateApiGateKey(dataDir: string): { key: string; created: boolean; path: string } {
  const path = apiGateKeyPath(dataDir);
  if (existsSync(path)) {
    const existing = readFileSync(path, "utf8").trim();
    if (existing.length >= 16) return { key: existing, created: false, path };
  }
  const key = generateApiGateKey();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { key, created: true, path };
}

/** Rotates `<dataDir>/api-gate.key` to a fresh 256-bit key (`0o600`). */
export function rotateApiGateKey(dataDir: string): { key: string; path: string } {
  const path = apiGateKeyPath(dataDir);
  const key = generateApiGateKey();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { key, path };
}

/** Constant-time SHA-256 comparison so gate verification leaks neither key length nor prefix bytes. */
export function verifyApiGateKey(provided: string | undefined, expected: string | null | undefined): boolean {
  if (!expected) return true;
  if (!provided) return false;
  const clean = provided.trim();
  if (!clean) return false;
  return timingSafeEqual(sha256(clean), sha256(expected));
}
