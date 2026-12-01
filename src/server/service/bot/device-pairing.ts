import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { createHash as shaHash, randomBytes, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ChatError } from "../../shared/chat.js";
import { currentJarvyVersion } from "../../shared/version.js";

/** One-time device enrollment tokens and native `jarvy-agent` binary distribution (A111).
 * Tokens are short-lived (default 10 min), stored only as SHA-256 hashes, rate-limited per IP,
 * and atomically burned on first redemption so shell history cannot be replayed. */

const TOKEN_PREFIX = "jvy_pair_";
const DEFAULT_TTL_SECONDS = 10 * 60;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 60 * 60;
const MAX_ACTIVE_TOKENS = 50;
const RATE_WINDOW_MS = 5 * 60_000;
const RATE_LIMIT_FAILS = 10;
const MAX_FAILURE_IPS = 4000;

interface StoredPairingToken {
  id: string;
  hash: string;
  name: string;
  expiresAt: number;
}

const sha256 = (value: string): string => shaHash("sha256").update(value).digest("hex");

function sanitizeName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, 40);
}

export class DevicePairingStore {
  private readonly byHash = new Map<string, StoredPairingToken>();
  private readonly byId = new Map<string, StoredPairingToken>();
  private readonly failures = new Map<string, number[]>();

  issue(input: { name?: unknown; ttlSeconds?: unknown } = {}): { id: string; token: string; name: string; expiresAt: number } {
    this.prune();
    if (this.byId.size >= MAX_ACTIVE_TOKENS) {
      const oldest = this.byId.values().next().value;
      if (oldest) this.delete(oldest);
    }
    const rawTtl = typeof input.ttlSeconds === "number" && Number.isFinite(input.ttlSeconds)
      ? Math.round(input.ttlSeconds)
      : DEFAULT_TTL_SECONDS;
    const ttl = Math.max(MIN_TTL_SECONDS, Math.min(MAX_TTL_SECONDS, rawTtl));
    const id = randomUUID();
    const token = `${TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
    const hash = sha256(token);
    const name = sanitizeName(input.name);
    const expiresAt = Date.now() + ttl * 1000;
    const entry: StoredPairingToken = { id, hash, name, expiresAt };
    this.byHash.set(hash, entry);
    this.byId.set(id, entry);
    return { id, token, name, expiresAt };
  }

  revoke(id: string): boolean {
    const entry = this.byId.get(id);
    if (!entry) return false;
    this.delete(entry);
    return true;
  }

  /** Non-destructive validation used to gate installer/binary downloads before `/enroll` burns the token (A112). */
  verifyActive(rawToken: unknown, remoteIp: string): boolean {
    this.prune();
    this.assertRateLimit(remoteIp);
    const token = typeof rawToken === "string" ? rawToken.trim() : "";
    if (!token.startsWith(TOKEN_PREFIX) || token.length < TOKEN_PREFIX.length + 16) {
      this.recordFailure(remoteIp);
      return false;
    }
    const entry = this.byHash.get(sha256(token));
    if (!entry || entry.expiresAt <= Date.now()) {
      if (entry) this.delete(entry);
      this.recordFailure(remoteIp);
      return false;
    }
    return true;
  }

  redeem(rawToken: unknown, remoteIp: string): { name: string } {
    this.prune();
    this.assertRateLimit(remoteIp);
    const token = typeof rawToken === "string" ? rawToken.trim() : "";
    if (!token.startsWith(TOKEN_PREFIX) || token.length < TOKEN_PREFIX.length + 16) {
      this.recordFailure(remoteIp);
      throw new ChatError(403, "Invalid or expired pairing token");
    }
    const entry = this.byHash.get(sha256(token));
    if (!entry || entry.expiresAt <= Date.now()) {
      if (entry) this.delete(entry);
      this.recordFailure(remoteIp);
      throw new ChatError(403, "Invalid or expired pairing token");
    }
    // Single-use burn: remove atomically before returning.
    this.delete(entry);
    return { name: entry.name };
  }

  private delete(entry: StoredPairingToken): void {
    this.byHash.delete(entry.hash);
    this.byId.delete(entry.id);
  }

  private prune(): void {
    const now = Date.now();
    for (const entry of this.byId.values()) {
      if (entry.expiresAt <= now) this.delete(entry);
    }
  }

  private assertRateLimit(ip: string): void {
    const now = Date.now();
    const list = (this.failures.get(ip) ?? []).filter(ts => now - ts < RATE_WINDOW_MS);
    if (list.length === 0) this.failures.delete(ip);
    else this.failures.set(ip, list);
    if (list.length >= RATE_LIMIT_FAILS) {
      throw new ChatError(403, "Too many invalid enrollment attempts; try again later");
    }
  }

  private recordFailure(ip: string): void {
    const now = Date.now();
    const list = (this.failures.get(ip) ?? []).filter(ts => now - ts < RATE_WINDOW_MS);
    list.push(now);
    this.failures.delete(ip);
    if (this.failures.size >= MAX_FAILURE_IPS) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    this.failures.set(ip, list);
  }
}

const AGENT_FILES: Record<string, string> = {
  "linux:x64": "jarvy-agent-linux-x64",
  "linux:arm64": "jarvy-agent-linux-arm64",
  "darwin:arm64": "jarvy-agent-darwin-arm64",
  "darwin:x64": "jarvy-agent-darwin-x64",
  "win32:x64": "jarvy-agent-win32-x64.exe",
};

const REPO_RELEASES_BASE = "https://github.com/AzzzGoodFish/Jarvy/releases";
const agentHashCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();
const agentDownloads = new Map<string, Promise<AgentBinaryAsset | null>>();

export interface AgentBinaryAsset {
  path: string;
  filename: string;
  size: number;
  sha256: string;
  version: string;
  open: () => NodeJS.ReadableStream;
}

function agentFileSha256(path: string, mtimeMs: number, size: number): string {
  const cached = agentHashCache.get(path);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.sha256;
  const digest = shaHash("sha256").update(readFileSync(path)).digest("hex");
  agentHashCache.set(path, { mtimeMs, size, sha256: digest });
  return digest;
}

function readAgentAsset(path: string, filename: string, version: string): AgentBinaryAsset {
  const st = statSync(path);
  const sha256 = agentFileSha256(path, st.mtimeMs, st.size);
  return { path, filename, size: st.size, sha256, version, open: () => createReadStream(path) };
}

/** Resolves a locally built `jarvy-agent` binary from `dist/agent/`, or null when not present locally. */
export function resolveAgentBinary(platform: string, arch: string): AgentBinaryAsset | null {
  const filename = AGENT_FILES[`${platform}:${arch}`];
  if (!filename) return null;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../agent", filename),
    resolve(here, "../../../../dist/agent", filename),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return readAgentAsset(path, filename, currentJarvyVersion());
  }
  return null;
}

async function downloadVerifiedAgent(baseUrl: string, filename: string, destPath: string): Promise<boolean> {
  const url = `${baseUrl.replace(/\/+$/, "")}/${filename}`;
  const res = await fetch(url, {
    headers: { "User-Agent": `jarvy/${currentJarvyVersion()}` },
    signal: AbortSignal.timeout(90_000),
  });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`Agent binary download answered HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0) throw new Error("Downloaded agent binary was empty");

  // Verify against companion `.sha256` sidecar when published alongside the release asset.
  const shaRes = await fetch(`${url}.sha256`, {
    headers: { "User-Agent": `jarvy/${currentJarvyVersion()}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (shaRes?.ok) {
    const expected = (await shaRes.text()).trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("Invalid agent SHA-256 checksum file");
    const actual = shaHash("sha256").update(bytes).digest("hex");
    if (actual !== expected) throw new Error("Downloaded jarvy-agent SHA-256 checksum mismatch");
  }

  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.part.${process.pid}.${Date.now()}`;
  try {
    await writeFile(tmp, bytes, { mode: 0o755 });
    await chmod(tmp, 0o755);
    await rename(tmp, destPath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return true;
}

/** Resolves `jarvy-agent` from local `dist/agent/`, persistent `<dataDir>/agent-cache/`, or downloads & caches it
 * on demand from GitHub Releases with SHA-256 verification so `@goodfish/jarvy` stays lean (~2 MB). */
export async function ensureAgentBinary(dataDir: string, platform: string, arch: string): Promise<AgentBinaryAsset | null> {
  const filename = AGENT_FILES[`${platform}:${arch}`];
  if (!filename) return null;
  const local = resolveAgentBinary(platform, arch);
  if (local) return local;

  const ver = currentJarvyVersion();
  const cachedPath = resolve(dataDir, "agent-cache", `v${ver}`, filename);
  if (existsSync(cachedPath)) return readAgentAsset(cachedPath, filename, ver);

  const key = `${cachedPath}`;
  const inflight = agentDownloads.get(key);
  if (inflight) return inflight;

  const job = (async (): Promise<AgentBinaryAsset | null> => {
    const customBase = process.env.JARVY_AGENT_BASE_URL?.trim();
    const bases = customBase
      ? [customBase]
      : [`${REPO_RELEASES_BASE}/download/v${ver}`, `${REPO_RELEASES_BASE}/latest/download`];
    for (const base of bases) {
      try {
        if (await downloadVerifiedAgent(base, filename, cachedPath)) {
          return readAgentAsset(cachedPath, filename, ver);
        }
      } catch (error) {
        console.error(`[agent-cache] failed to fetch ${filename} from ${base}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return null;
  })();

  agentDownloads.set(key, job);
  try { return await job; } finally { agentDownloads.delete(key); }
}

/** Resolves the bundled standalone `jarvy-node.mjs` CLI beside the server bundle (A115), or null when not built yet. */
export function resolveNodeBundle(): { path: string; size: number; sha256: string; version: string; open: () => NodeJS.ReadableStream } | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "./jarvy-node.mjs"),                  // bundled dist/server/cli.js -> dist/server/jarvy-node.mjs
    resolve(here, "../../../../dist/server/jarvy-node.mjs"), // running from src/server/service/bot/
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const st = statSync(path);
    const sha256 = agentFileSha256(path, st.mtimeMs, st.size);
    return { path, size: st.size, sha256, version: currentJarvyVersion(), open: () => createReadStream(path) };
  }
  return null;
}

export { renderInstallNodeSh, renderInstallPs1, renderInstallSh } from "./device-installers.js";
