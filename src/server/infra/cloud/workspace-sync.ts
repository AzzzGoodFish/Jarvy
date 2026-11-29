import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { decryptEnvelope, deriveBotWorkspaceKey, encryptEnvelope, isSafeCloudId, isValidSha256 } from "./crypto.js";
import type { S3Client } from "./s3-client.js";

/** Content-addressed incremental sync for Bot workspaces (`bots/<botId>/workspace/`, A107/A116).
 * Uses Bot-isolated HKDF-derived encryption keys (`workspaces/v2/<botId>/blobs/<ab>/<sha256>.enc`) so remote
 * compute nodes never receive the global cloud vault key, while remaining backwards-compatible with legacy v1 blobs. */

export interface WorkspaceFileEntry {
  path: string;
  sha256: string;
  size: number;
  mode: number;
  mtimeMs: number;
}

export interface WorkspaceManifest {
  version: 1;
  keyScope?: "bot-v2";
  botId: string;
  rev: number;
  updatedAt: number;
  digest: string;
  files: WorkspaceFileEntry[];
}

const DEFAULT_IGNORES = new Set([
  "node_modules", ".venv", "venv", "__pycache__", "target", ".cache", "temp", ".DS_Store",
]);

/** Skip individual files larger than 100 MiB during automatic background workspace sync. */
const MAX_WORKSPACE_FILE_BYTES = 100 * 1024 * 1024;
const TEMP_UPLOAD_PATTERN = /^\.jarvy-upload-[a-f0-9]+\.part$/;

export function legacyBlobKey(prefix: string, sha256: string): string {
  if (!isValidSha256(sha256)) throw new Error("Invalid workspace blob sha256");
  const lower = sha256.toLowerCase();
  return `${prefix}workspaces/blobs/${lower.slice(0, 2)}/${lower}.enc`;
}

export function botBlobKey(prefix: string, botId: string, sha256: string): string {
  if (!isSafeCloudId(botId)) throw new Error(`Invalid botId: ${botId}`);
  if (!isValidSha256(sha256)) throw new Error("Invalid workspace blob sha256");
  const lower = sha256.toLowerCase();
  return `${prefix}workspaces/v2/${botId}/blobs/${lower.slice(0, 2)}/${lower}.enc`;
}

export function manifestKey(prefix: string, botId: string, rev: number): string {
  if (!isSafeCloudId(botId)) throw new Error(`Invalid botId: ${botId}`);
  if (!Number.isInteger(rev) || rev < 0) throw new Error(`Invalid workspace rev: ${rev}`);
  return `${prefix}workspaces/${botId}/manifest-r${rev}.json.enc`;
}

export function safeFileMode(mode: number | undefined): number {
  const masked = (typeof mode === "number" && Number.isFinite(mode) ? mode : 0o644) & 0o755;
  return masked & 0o111 ? 0o755 : 0o644;
}

/** Validates a relative POSIX manifest entry path and rejects traversal, Windows drives, backslashes, and symlinks. */
export async function resolveSafeWorkspaceDest(rootReal: string, relPath: string): Promise<string | null> {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0") || /^[A-Za-z]:/.test(relPath)) {
    return null;
  }
  const segments = relPath.split("/");
  if (segments.some(seg => !seg || seg === "." || seg === "..")) return null;
  let cursor = rootReal;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    const stat = await lstat(cursor).catch(() => null);
    if (stat?.isSymbolicLink()) return null;
    if (i < segments.length - 1 && stat && !stat.isDirectory()) return null;
  }
  const rel = relative(rootReal, cursor);
  if (!rel || rel.startsWith("..") || rel.includes("\0")) return null;
  return cursor;
}

async function loadIgnoreRules(wsDir: string): Promise<Set<string>> {
  const rules = new Set(DEFAULT_IGNORES);
  const text = await readFile(join(wsDir, ".jarvyignore"), "utf8").catch(() => "");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/\/+$/, "");
    if (!line || line.startsWith("#")) continue;
    rules.add(line);
  }
  return rules;
}

function isIgnored(relPosix: string, name: string, ignores: Set<string>): boolean {
  if (TEMP_UPLOAD_PATTERN.test(name)) return true;
  if (ignores.has(name) || ignores.has(relPosix)) return true;
  for (const segment of relPosix.split("/")) if (ignores.has(segment)) return true;
  return false;
}

export async function scanWorkspace(wsDir: string): Promise<{ files: WorkspaceFileEntry[]; digest: string }> {
  const realRoot = await realpath(wsDir).catch(() => null);
  if (!realRoot) return { files: [], digest: "" };
  const ignores = await loadIgnoreRules(realRoot);
  const files: WorkspaceFileEntry[] = [];

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(realRoot, full).split(sep).join("/");
      if (isIgnored(rel, entry.name, ignores)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { await walk(full); continue; }
      if (!entry.isFile()) continue;
      const info = await lstat(full).catch(() => null);
      if (!info || !info.isFile() || info.size > MAX_WORKSPACE_FILE_BYTES) continue;
      const bytes = await readFile(full).catch(() => null);
      if (!bytes) continue;
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const mode = (info.mode & 0o111) ? 0o755 : 0o644;
      files.push({ path: rel, sha256, size: bytes.length, mode, mtimeMs: Math.round(info.mtimeMs) });
    }
  };

  await walk(realRoot);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const digestHash = createHash("sha256");
  for (const f of files) digestHash.update(`${f.path}\0${f.sha256}\0${f.mode}\n`);
  return { files, digest: digestHash.digest("hex") };
}

/** Decrypts a workspace manifest with the Bot-scoped key first, falling back to the legacy master key if needed. */
export function openWorkspaceManifest(
  rawBody: Buffer,
  masterKey: Buffer,
  botId: string,
  objectKey: string,
): { manifest: WorkspaceManifest; key: Buffer; legacy: boolean } {
  const botKey = deriveBotWorkspaceKey(masterKey, botId);
  try {
    const parsed = JSON.parse(decryptEnvelope(rawBody, botKey, objectKey).toString("utf8")) as WorkspaceManifest;
    return { manifest: parsed, key: botKey, legacy: false };
  } catch {
    const parsed = JSON.parse(decryptEnvelope(rawBody, masterKey, objectKey).toString("utf8")) as WorkspaceManifest;
    return { manifest: parsed, key: masterKey, legacy: true };
  }
}

export async function syncWorkspaceUp(options: {
  s3: S3Client;
  key: Buffer;
  prefix: string;
  botId: string;
  localDir: string;
  prevDigest?: string;
  prevRev?: number;
  knownBlobs: Set<string>;
  assertHeld: () => void;
}): Promise<{ changed: boolean; rev: number; digest: string; manifest?: string; uploadedBlobs: number }> {
  const { s3, key: masterKey, prefix, botId, localDir, prevDigest, prevRev = 0, knownBlobs, assertHeld } = options;
  const botKey = deriveBotWorkspaceKey(masterKey, botId);
  const { files, digest } = await scanWorkspace(localDir);
  if (!files.length && !prevDigest) return { changed: false, rev: prevRev, digest: "", uploadedBlobs: 0 };
  if (digest === prevDigest) return { changed: false, rev: prevRev, digest, uploadedBlobs: 0 };

  let uploadedBlobs = 0;
  for (const entry of files) {
    assertHeld();
    const targetKey = botBlobKey(prefix, botId, entry.sha256);
    if (knownBlobs.has(targetKey)) continue;
    const exists = await s3.head(targetKey);
    if (!exists) {
      const plain = await readFile(join(localDir, ...entry.path.split("/")));
      const envelope = encryptEnvelope(plain, botKey, targetKey, true);
      await s3.put(targetKey, envelope);
      uploadedBlobs++;
    }
    knownBlobs.add(targetKey);
  }

  assertHeld();
  const rev = prevRev + 1;
  const mKey = manifestKey(prefix, botId, rev);
  const manifest: WorkspaceManifest = { version: 1, keyScope: "bot-v2", botId, rev, updatedAt: Date.now(), digest, files };
  await s3.put(mKey, encryptEnvelope(Buffer.from(JSON.stringify(manifest), "utf8"), botKey, mKey, true));
  return { changed: true, rev, digest, manifest: mKey, uploadedBlobs };
}

export async function restoreWorkspaceDown(options: {
  s3: S3Client;
  key: Buffer;
  prefix: string;
  botId: string;
  manifestObjectKey: string;
  localDir: string;
}): Promise<WorkspaceManifest | null> {
  const { s3, key: masterKey, prefix, botId, manifestObjectKey, localDir } = options;
  const res = await s3.get(manifestObjectKey);
  if (!res) return null;
  const { manifest, key: wsKey, legacy } = openWorkspaceManifest(res.body, masterKey, botId, manifestObjectKey);
  await mkdir(localDir, { recursive: true, mode: 0o700 });
  const rootReal = await realpath(localDir);
  const wanted = new Set<string>();

  for (const entry of manifest.files) {
    if (!isValidSha256(entry.sha256)) continue;
    const dest = await resolveSafeWorkspaceDest(rootReal, entry.path);
    if (!dest) continue;
    wanted.add(entry.path);
    const existing = await readFile(dest).catch(() => null);
    if (existing && createHash("sha256").update(existing).digest("hex") === entry.sha256) continue;
    const bKey = legacy ? legacyBlobKey(prefix, entry.sha256) : botBlobKey(prefix, botId, entry.sha256);
    const blob = await s3.get(bKey);
    if (!blob) throw new Error(`Missing workspace blob ${bKey} referenced by ${manifestObjectKey}`);
    const plain = decryptEnvelope(blob.body, wsKey, bKey);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    const mode = safeFileMode(entry.mode);
    const part = `${dest}.jarvy-restore.part`;
    await writeFile(part, plain, { mode });
    await chmod(part, mode);
    await rename(part, dest);
  }

  const ignores = await loadIgnoreRules(rootReal);
  const prune = async (dir: string): Promise<void> => {
    const items = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      const full = join(dir, item.name);
      const rel = relative(rootReal, full).split(sep).join("/");
      if (isIgnored(rel, item.name, ignores)) continue;
      if (item.isDirectory()) {
        await prune(full);
        const remaining = await readdir(full).catch(() => []);
        if (!remaining.length) await rm(full, { recursive: true, force: true });
      } else if (!wanted.has(rel)) {
        await rm(full, { force: true });
      }
    }
  };
  await prune(rootReal);
  return manifest;
}

/** Re-encrypts a legacy global-key workspace manifest & blobs into Bot-isolated `bot-v2` objects on the server so
 * remote compute nodes NEVER receive the global cloud encryption key (P0 #3). */
export async function migrateLegacyWorkspaceToBotV2(options: {
  s3: S3Client;
  masterKey: Buffer;
  prefix: string;
  botId: string;
  manifest: WorkspaceManifest;
  knownBlobs: Set<string>;
}): Promise<{ rev: number; manifestKey: string; manifest: WorkspaceManifest }> {
  const { s3, masterKey, prefix, botId, manifest, knownBlobs } = options;
  const botKey = deriveBotWorkspaceKey(masterKey, botId);
  for (const entry of manifest.files) {
    if (!isValidSha256(entry.sha256)) continue;
    const targetKey = botBlobKey(prefix, botId, entry.sha256);
    if (knownBlobs.has(targetKey)) continue;
    if (!(await s3.head(targetKey))) {
      const oldKey = legacyBlobKey(prefix, entry.sha256);
      const oldObj = await s3.get(oldKey);
      if (!oldObj) throw new Error(`Missing legacy workspace blob ${oldKey}`);
      const plain = decryptEnvelope(oldObj.body, masterKey, oldKey);
      await s3.put(targetKey, encryptEnvelope(plain, botKey, targetKey, true));
    }
    knownBlobs.add(targetKey);
  }
  const nextRev = manifest.rev + 1;
  const mKey = manifestKey(prefix, botId, nextRev);
  const next: WorkspaceManifest = { ...manifest, keyScope: "bot-v2", rev: nextRev, updatedAt: Date.now() };
  await s3.put(mKey, encryptEnvelope(Buffer.from(JSON.stringify(next), "utf8"), botKey, mKey, true));
  return { rev: nextRev, manifestKey: mKey, manifest: next };
}
