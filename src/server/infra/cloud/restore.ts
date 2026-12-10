import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { CloudStorageConfig } from "../../shared/cloud-storage.js";
import { DATABASE_FILENAME } from "../storage/store.js";
import { keyDirectory } from "../vault/master-key.js";
import { decryptEnvelope, decryptFileEnvelope, hashFileSha256, isSafeCloudId, openVaultMeta, type CloudVaultMeta } from "./crypto.js";
import { S3Client } from "./s3-client.js";
import { restoreWorkspaceDown } from "./workspace-sync.js";

/** Shared cloud manifest types and disk-restore routines used by both `CloudSync.prepareBeforeOpen`
 * and standalone `jarvy server restore` (A107). */

export const LOCAL_SYNC_MARKER = ".cloud-sync.json";

export interface CloudBotState {
  historyKey?: string;
  historyHash?: string;
  historyRev?: number;
  sessions: Record<string, { key: string; sha256: string }>;
  workspaceKey?: string;
  workspaceRev?: number;
  workspaceDigest?: string;
}

export interface CloudManifestState {
  version: 1;
  epoch: number;
  updatedAt: number;
  dbKey?: string;
  dbHash?: string;
  dbRev: number;
  bots: Record<string, CloudBotState>;
}

export interface LocalSyncMarker {
  epoch: number;
  dbRev: number;
  updatedAt: number;
}

const SAFE_SESSION_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const STALE_TEMP_FILE_RE = /^(?:\.cloud-(?:db|hist)-.*\.sqlite|.*\.(?:restore|enc)\.part)$/;

/** Removes leftover `.cloud-*.sqlite` / `*.restore.part` / `*.enc.part` temp files left behind by interrupted syncs or restores. */
export async function cleanupStaleCloudTempFiles(dataDir: string): Promise<void> {
  const cleanDir = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !STALE_TEMP_FILE_RE.test(entry.name)) continue;
      await rm(join(dir, entry.name), { force: true }).catch(() => {});
    }
  };
  await cleanDir(dataDir);
  const botsDir = join(dataDir, "bots");
  const bots = await readdir(botsDir, { withFileTypes: true }).catch(() => []);
  for (const bot of bots) {
    if (bot.isDirectory()) await cleanDir(join(botsDir, bot.name));
  }
}

async function hasNonEmptyWal(dbPath: string): Promise<boolean> {
  const info = await stat(`${dbPath}-wal`).catch(() => null);
  return Boolean(info && info.size > 0);
}

async function localFileMatchesSha256(filePath: string, expected?: string, checkWal = false): Promise<boolean> {
  if (!expected || !existsSync(filePath)) return false;
  if (checkWal && await hasNonEmptyWal(filePath)) return false;
  const actual = await hashFileSha256(filePath).catch(() => "");
  return actual === expected;
}

/** Streams a cloud object to a temp file, decrypts & gunzips it in streaming fashion, then atomically replaces `targetPath`. */
async function restoreEncryptedSqliteFile(options: {
  s3: S3Client;
  key: Buffer;
  objectKey: string;
  targetPath: string;
  expectedHash?: string;
  required?: boolean;
}): Promise<boolean> {
  const { s3, key, objectKey, targetPath, expectedHash, required } = options;
  if (await localFileMatchesSha256(targetPath, expectedHash, true)) return false;
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const encPart = `${targetPath}.enc.part`;
  const plainPart = `${targetPath}.restore.part`;
  try {
    const downloaded = await s3.getToFile(objectKey, encPart);
    if (!downloaded) {
      if (required) throw new Error(`Cloud database snapshot missing: ${objectKey}`);
      return false;
    }
    await decryptFileEnvelope(encPart, plainPart, key, objectKey);
    await rm(`${targetPath}-wal`, { force: true }).catch(() => {});
    await rm(`${targetPath}-shm`, { force: true }).catch(() => {});
    await rename(plainPart, targetPath);
    return true;
  } finally {
    await rm(encPart, { force: true }).catch(() => {});
    await rm(plainPart, { force: true }).catch(() => {});
  }
}

/** Restores `<config>/jarvy/<installationId>.key` from `meta/master-key.enc` if absent locally. */
export async function restoreMasterKeyFile(
  s3: S3Client,
  key: Buffer,
  prefix: string,
  installationId: string,
  overwrite = false,
): Promise<string | null> {
  if (!isSafeCloudId(installationId)) {
    throw new Error("Invalid installationId in cloud vault metadata");
  }
  const dest = join(keyDirectory(), `${installationId}.key`);
  if (!overwrite && existsSync(dest)) return dest;
  const objKey = `${prefix}meta/master-key.enc`;
  const res = await s3.get(objKey);
  if (!res) return null;
  const rawKey = decryptEnvelope(res.body, key, objKey);
  if (rawKey.length !== 32) throw new Error("Restored master key is damaged");
  await mkdir(keyDirectory(), { recursive: true, mode: 0o700 });
  await writeFile(dest, `${rawKey.toString("base64")}\n`, { mode: 0o600 });
  await chmod(dest, 0o600);
  return dest;
}

/** Applies a decrypted `CloudManifestState` onto `dataDir` (DB, Bot history DBs, Pi JSONL sessions, workspaces). */
export async function applyCloudStateToDisk(options: {
  s3: S3Client;
  key: Buffer;
  prefix: string;
  dataDir: string;
  cloudState: CloudManifestState;
}): Promise<void> {
  const { s3, key, prefix, dataDir, cloudState } = options;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  if (cloudState.dbKey) {
    await restoreEncryptedSqliteFile({
      s3,
      key,
      objectKey: cloudState.dbKey,
      targetPath: join(dataDir, DATABASE_FILENAME),
      expectedHash: cloudState.dbHash,
      required: true,
    });
  }

  for (const [botId, botState] of Object.entries(cloudState.bots)) {
    if (!isSafeCloudId(botId)) continue;
    const botDir = join(dataDir, "bots", botId);
    if (botState.historyKey) {
      await restoreEncryptedSqliteFile({
        s3,
        key,
        objectKey: botState.historyKey,
        targetPath: join(botDir, "history.db"),
        expectedHash: botState.historyHash,
      });
    }
    for (const [filename, meta] of Object.entries(botState.sessions ?? {})) {
      if (!SAFE_SESSION_FILENAME_RE.test(filename) || filename === "." || filename === ".." || filename.includes("..")) continue;
      const dest = join(botDir, "agent", "pi", "sessions", filename);
      if (await localFileMatchesSha256(dest, meta.sha256)) continue;
      const res = await s3.get(meta.key);
      if (!res) continue;
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, decryptEnvelope(res.body, key, meta.key), { mode: 0o600 });
    }
    if (botState.workspaceKey) {
      await restoreWorkspaceDown({
        s3,
        key,
        prefix,
        botId,
        manifestObjectKey: botState.workspaceKey,
        localDir: join(botDir, "workspace"),
      });
    }
  }
}

/** Standalone restore utility for `jarvy server restore`: pulls vault, master key, DB, sessions, workspaces, and optional attachments. */
export async function restoreFromCloud(
  config: CloudStorageConfig,
  dataDir: string,
  options: { force?: boolean; includeAttachments?: boolean } = {},
): Promise<{ dbRev: number; bots: number; attachments: number }> {
  const targetDir = resolve(dataDir);
  if (!options.force && existsSync(join(targetDir, DATABASE_FILENAME))) {
    throw new Error(`Target data directory already contains ${DATABASE_FILENAME}. Pass --force to overwrite.`);
  }
  const prefix = config.prefix ? `${config.prefix.replace(/^\/+|\/+$/g, "")}/` : "";
  const s3 = new S3Client({
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    pathStyle: config.pathStyle,
  });

  const vaultObj = await s3.get(`${prefix}meta/vault.json`);
  if (!vaultObj) throw new Error(`No Jarvy cloud vault found at s3://${config.bucket}/${prefix}`);
  const vault = JSON.parse(vaultObj.body.toString("utf8")) as CloudVaultMeta;
  const key = openVaultMeta(vault, config.recoveryKey);
  await restoreMasterKeyFile(s3, key, prefix, vault.installationId, Boolean(options.force));

  const stateKey = `${prefix}meta/state.json.enc`;
  const stateObj = await s3.get(stateKey);
  if (!stateObj) throw new Error(`Cloud vault exists, but no state snapshot (${stateKey}) has been uploaded yet.`);
  const cloudState = JSON.parse(decryptEnvelope(stateObj.body, key, stateKey).toString("utf8")) as CloudManifestState;
  await applyCloudStateToDisk({ s3, key, prefix, dataDir: targetDir, cloudState });

  let attachments = 0;
  if (options.includeAttachments) {
    const list = await s3.list(`${prefix}attachments/`);
    for (const item of list) {
      const m = /attachments\/([a-f\d]{2})\/([a-f\d-]+)\.enc$/.exec(item.key);
      if (!m) continue;
      const res = await s3.get(item.key);
      if (!res) continue;
      const dest = join(targetDir, "attachments", m[1]!, m[2]!);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, decryptEnvelope(res.body, key, item.key), { mode: 0o600 });
      attachments++;
    }
  }
  const marker: LocalSyncMarker = { epoch: cloudState.epoch, dbRev: cloudState.dbRev, updatedAt: Date.now() };
  await writeFile(join(targetDir, LOCAL_SYNC_MARKER), JSON.stringify(marker, null, 2), { mode: 0o600 });
  return { dbRev: cloudState.dbRev, bots: Object.keys(cloudState.bots).length, attachments };
}

/** Streams active top-level Pi `.jsonl` session files to S3 using a stat cache, and prunes archived segments
 * that were rotated out of `sessions/` into `sessions/archive/`. */
export async function syncBotSessions(options: {
  botId: string;
  botDir: string;
  botState: CloudBotState;
  stamps: Map<string, string>;
  objectKey: (file: string) => string;
  assertHeld: () => void;
  uploadFile: (srcPath: string, objKey: string) => Promise<void>;
}): Promise<boolean> {
  const { botId, botDir, botState, stamps, objectKey, assertHeld, uploadFile } = options;
  const sessDir = join(botDir, "agent", "pi", "sessions");
  const activeFiles = new Set<string>();
  let changed = false;
  for (const file of await readdir(sessDir).catch(() => [])) {
    if (!file.endsWith(".jsonl")) continue;
    activeFiles.add(file);
    const fullPath = join(sessDir, file);
    const st = await stat(fullPath).catch(() => null);
    if (!st?.isFile()) continue;
    const stampKey = `${botId}/${file}`, stamp = `${st.size}:${st.mtimeMs}`;
    if (botState.sessions[file]?.sha256 && stamps.get(stampKey) === stamp) continue;
    const hash = await hashFileSha256(fullPath).catch(() => null);
    if (!hash) continue;
    if (botState.sessions[file]?.sha256 !== hash) {
      assertHeld();
      const objKey = objectKey(file);
      await uploadFile(fullPath, objKey);
      botState.sessions[file] = { key: objKey, sha256: hash };
      changed = true;
    }
    stamps.set(stampKey, stamp);
  }
  for (const prev of Object.keys(botState.sessions)) {
    if (!activeFiles.has(prev)) {
      delete botState.sessions[prev];
      stamps.delete(`${botId}/${prev}`);
      changed = true;
    }
  }
  return changed;
}
