import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rm, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip, gunzipSync, gzip, gzipSync } from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(gzip);

/** Client-side AES-256-GCM envelope encryption for cloud storage objects (A107/A116).
 * Wire format: `[4B magic "JVY1"] [1B flags: bit0=gzip] [12B IV] [ciphertext] [16B GCM auth tag]`.
 * Associated data (AAD) binds each ciphertext strictly to its S3 object key (`jarvy-cloud:v1:<key>`). */

const MAGIC = Buffer.from("JVY1", "ascii");
const FLAG_GZIP = 0x01;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + 1 + IV_BYTES;
const VERIFY_TEXT = "jarvy-cloud-vault-v1";
const KEY_PREFIX = "jarvy:v1:";
const MAX_GUNZIP_BYTES = 512 * 1024 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9-]+$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;

export function isSafeCloudId(value: string): boolean {
  return value.length > 0 && value.length <= 128 && SAFE_ID_RE.test(value);
}

export function isValidSha256(value: string): boolean {
  return SHA256_RE.test(value);
}

/** Derives a Bot-scoped 256-bit AES workspace key via HKDF-SHA256 so remote compute nodes NEVER receive the
 * global cloud vault encryption key protecting `meta/master-key.enc`, `jarvy.db`, or other Bots (P0 #3). */
export function deriveBotWorkspaceKey(masterCloudKey: Buffer, botId: string): Buffer {
  if (!isSafeCloudId(botId)) throw new Error(`Invalid botId for workspace key derivation: ${botId}`);
  return Buffer.from(hkdfSync("sha256", masterCloudKey, Buffer.from("jarvy-cloud-workspace-v2", "utf8"), Buffer.from(`bot:${botId}`, "utf8"), 32));
}

export interface CloudVaultMeta {
  version: 1;
  kdf: "raw" | "scrypt";
  salt: string;
  verify: string;
  installationId: string;
  createdAt: number;
}

/** Generates a fresh 256-bit recovery key suitable for `JARVY_RECOVERY_KEY` / `--recovery-key`. */
export function generateRecoveryKey(): string {
  return `${KEY_PREFIX}${randomBytes(32).toString("base64")}`;
}

/** Derives a 32-byte AES key from either a `jarvy:v1:<base64-32B>` key or a human passphrase (via scrypt). */
export function deriveCloudKey(recoveryKey: string, saltBase64: string): { key: Buffer; kdf: "raw" | "scrypt" } {
  const trimmed = recoveryKey.trim();
  if (!trimmed) throw new Error("Cloud recovery key cannot be empty");
  if (trimmed.startsWith(KEY_PREFIX)) {
    const raw = Buffer.from(trimmed.slice(KEY_PREFIX.length), "base64");
    if (raw.length !== 32) throw new Error("Invalid jarvy:v1 recovery key (expected 32 base64 bytes)");
    return { key: raw, kdf: "raw" };
  }
  const salt = Buffer.from(saltBase64, "base64");
  if (salt.length < 16) throw new Error("Invalid vault salt");
  const derived = scryptSync(trimmed, salt, 32, { N: 16_384, r: 8, p: 1 });
  return { key: derived, kdf: "scrypt" };
}

export function createVaultMeta(recoveryKey: string, installationId: string): { meta: CloudVaultMeta; key: Buffer } {
  const salt = randomBytes(16).toString("base64");
  const { key, kdf } = deriveCloudKey(recoveryKey, salt);
  const verify = encryptEnvelope(Buffer.from(VERIFY_TEXT, "utf8"), key, "meta/vault.verify", false).toString("base64");
  return {
    key,
    meta: { version: 1, kdf, salt, verify, installationId, createdAt: Date.now() },
  };
}

export function openVaultMeta(meta: CloudVaultMeta, recoveryKey: string): Buffer {
  if (meta.version !== 1) throw new Error(`Unsupported cloud vault version: ${String(meta.version)}`);
  const { key } = deriveCloudKey(recoveryKey, meta.salt);
  try {
    const plain = decryptEnvelope(Buffer.from(meta.verify, "base64"), key, "meta/vault.verify").toString("utf8");
    if (plain !== VERIFY_TEXT) throw new Error("mismatch");
    return key;
  } catch {
    throw new Error("Wrong recovery key for this cloud storage bucket");
  }
}

export function encryptEnvelope(plain: Buffer | Uint8Array, key: Buffer, objectKey: string, compress = true): Buffer {
  const input = Buffer.isBuffer(plain) ? plain : Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength);
  let payload = input;
  let flags = 0;
  if (compress && input.length >= 64) {
    const zipped = gzipSync(input, { level: 3 });
    if (zipped.length < input.length) {
      payload = zipped;
      flags |= FLAG_GZIP;
    }
  }
  return sealPayload(payload, flags, key, objectKey);
}

/** Non-blocking envelope encryption for medium/large buffers (runs gzip on libuv threadpool). */
export async function encryptEnvelopeAsync(plain: Buffer | Uint8Array, key: Buffer, objectKey: string, compress = true): Promise<Buffer> {
  const input = Buffer.isBuffer(plain) ? plain : Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength);
  let payload = input;
  let flags = 0;
  if (compress && input.length >= 64) {
    const zipped = await gzipAsync(input, { level: 3 });
    if (zipped.length < input.length) {
      payload = zipped;
      flags |= FLAG_GZIP;
    }
  }
  return sealPayload(payload, flags, key, objectKey);
}

/** Streaming SHA-256 hash of a file on disk without loading it into memory. */
export function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/** Streaming file → gzip(level 3) → AES-256-GCM envelope encryption. Avoids loading multi-hundred-MB
 * SQLite snapshots into RAM and keeps the Node event loop responsive on small 2 GB VPS hosts. */
export function encryptFileEnvelope(filePath: string, key: Buffer, objectKey: string, compress = true): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const iv = randomBytes(IV_BYTES);
    const flags = compress ? FLAG_GZIP : 0;
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`jarvy-cloud:v1:${objectKey}`, "utf8"));
    const header = Buffer.allocUnsafe(HEADER_BYTES);
    MAGIC.copy(header, 0);
    header[MAGIC.length] = flags;
    iv.copy(header, MAGIC.length + 1);
    const chunks: Buffer[] = [header];
    const src = createReadStream(filePath, { highWaterMark: 256 * 1024 });
    const z = compress ? createGzip({ level: 3 }) : null;
    const fail = (err: Error) => { src.destroy(); z?.destroy(); cipher.destroy(); reject(err); };
    src.on("error", fail);
    cipher.on("error", fail);
    cipher.on("data", (chunk: Buffer) => chunks.push(chunk));
    cipher.on("end", () => {
      chunks.push(cipher.getAuthTag());
      resolve(Buffer.concat(chunks));
    });
    if (z) {
      z.on("error", fail);
      src.pipe(z).pipe(cipher);
    } else {
      src.pipe(cipher);
    }
  });
}

/** Streaming file → optional gzip(level 3) → AES-256-GCM directly to an encrypted file on disk,
 * computing total byte length and SHA-256 hex on the fly without ever buffering ciphertext in RAM. */
export async function encryptFileEnvelopeToFile(
  srcPath: string,
  destPath: string,
  key: Buffer,
  objectKey: string,
  compress = true,
): Promise<{ size: number; sha256: string }> {
  const iv = randomBytes(IV_BYTES);
  const flags = compress ? FLAG_GZIP : 0;
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`jarvy-cloud:v1:${objectKey}`, "utf8"));

  const header = Buffer.allocUnsafe(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header[MAGIC.length] = flags;
  iv.copy(header, MAGIC.length + 1);

  const hash = createHash("sha256");
  let size = 0;
  const out = createWriteStream(destPath, { mode: 0o600 });
  const writeChunk = (chunk: Buffer): Promise<void> => new Promise((resolveWrite, rejectWrite) => {
    hash.update(chunk);
    size += chunk.length;
    if (out.write(chunk)) { resolveWrite(); return; }
    out.once("drain", resolveWrite);
    out.once("error", rejectWrite);
  });

  try {
    await writeChunk(header);
    const src = createReadStream(srcPath, { highWaterMark: 256 * 1024 });
    const z = compress ? createGzip({ level: 3 }) : null;
    const bodyStream = z ? src.pipe(z).pipe(cipher) : src.pipe(cipher);
    await new Promise<void>((resolveStream, rejectStream) => {
      const fail = (err: Error) => { src.destroy(); z?.destroy(); cipher.destroy(); rejectStream(err); };
      src.on("error", fail);
      z?.on("error", fail);
      cipher.on("error", fail);
      out.on("error", fail);
      bodyStream.on("data", (chunk: Buffer) => {
        hash.update(chunk);
        size += chunk.length;
        if (!out.write(chunk)) {
          bodyStream.pause();
          out.once("drain", () => bodyStream.resume());
        }
      });
      bodyStream.on("end", () => resolveStream());
    });
    await writeChunk(cipher.getAuthTag());
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.once("error", rejectEnd);
      out.end(() => resolveEnd());
    });
    return { size, sha256: hash.digest("hex") };
  } catch (err) {
    out.destroy();
    await rm(destPath, { force: true }).catch(() => {});
    throw err;
  }
}

function sealPayload(payload: Buffer, flags: number, key: Buffer, objectKey: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`jarvy-cloud:v1:${objectKey}`, "utf8"));
  const out = Buffer.allocUnsafe(HEADER_BYTES + payload.length + TAG_BYTES);
  MAGIC.copy(out, 0);
  out[MAGIC.length] = flags;
  iv.copy(out, MAGIC.length + 1);
  const c1 = cipher.update(payload);
  c1.copy(out, HEADER_BYTES);
  const c2 = cipher.final();
  c2.copy(out, HEADER_BYTES + c1.length);
  cipher.getAuthTag().copy(out, HEADER_BYTES + c1.length + c2.length);
  return out;
}

export function decryptEnvelope(envelope: Buffer, key: Buffer, objectKey: string): Buffer {
  if (envelope.length < HEADER_BYTES + TAG_BYTES || !envelope.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error(`Corrupt cloud envelope for ${objectKey}`);
  }
  const flags = envelope[MAGIC.length]!;
  if ((flags & ~FLAG_GZIP) !== 0) {
    throw new Error(`Unsupported cloud envelope flags (${flags}) for ${objectKey}`);
  }
  const iv = envelope.subarray(MAGIC.length + 1, HEADER_BYTES);
  const tag = envelope.subarray(envelope.length - TAG_BYTES);
  const ciphertext = envelope.subarray(HEADER_BYTES, envelope.length - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`jarvy-cloud:v1:${objectKey}`, "utf8"));
  decipher.setAuthTag(tag);
  const payload = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return (flags & FLAG_GZIP) ? gunzipSync(payload, { maxOutputLength: MAX_GUNZIP_BYTES }) : payload;
}

/** Streaming AES-256-GCM envelope decryption + optional gunzip directly to a destination file.
 * Keeps peak RAM under a few MB even for multi-hundred-MB SQLite history backups, and removes
 * `destPath` if authentication (GCM tag / AAD) or decompression fails. */
export async function decryptFileEnvelope(srcPath: string, destPath: string, key: Buffer, objectKey: string): Promise<void> {
  const fh = await open(srcPath, "r");
  let header: Buffer;
  let tag: Buffer;
  let fileSize: number;
  try {
    const info = await fh.stat();
    fileSize = info.size;
    if (fileSize < HEADER_BYTES + TAG_BYTES) {
      throw new Error(`Corrupt cloud envelope for ${objectKey}`);
    }
    header = Buffer.allocUnsafe(HEADER_BYTES);
    const { bytesRead: hRead } = await fh.read(header, 0, HEADER_BYTES, 0);
    if (hRead !== HEADER_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error(`Corrupt cloud envelope for ${objectKey}`);
    }
    tag = Buffer.allocUnsafe(TAG_BYTES);
    const { bytesRead: tRead } = await fh.read(tag, 0, TAG_BYTES, fileSize - TAG_BYTES);
    if (tRead !== TAG_BYTES) {
      throw new Error(`Corrupt cloud envelope for ${objectKey}`);
    }
  } finally {
    await fh.close();
  }

  const flags = header[MAGIC.length]!;
  if ((flags & ~FLAG_GZIP) !== 0) {
    throw new Error(`Unsupported cloud envelope flags (${flags}) for ${objectKey}`);
  }
  const iv = header.subarray(MAGIC.length + 1, HEADER_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`jarvy-cloud:v1:${objectKey}`, "utf8"));
  decipher.setAuthTag(tag);

  const ciphertextBytes = fileSize - HEADER_BYTES - TAG_BYTES;
  try {
    if (ciphertextBytes === 0) {
      const payload = decipher.final();
      const plain = (flags & FLAG_GZIP) ? gunzipSync(payload, { maxOutputLength: MAX_GUNZIP_BYTES }) : payload;
      await writeFile(destPath, plain, { mode: 0o600 });
      return;
    }
    const src = createReadStream(srcPath, {
      start: HEADER_BYTES,
      end: fileSize - TAG_BYTES - 1,
      highWaterMark: 256 * 1024,
    });
    const out = createWriteStream(destPath, { mode: 0o600 });
    if (flags & FLAG_GZIP) {
      const gunzip = createGunzip({ maxOutputLength: MAX_GUNZIP_BYTES });
      await pipeline(src, decipher, gunzip, out);
    } else {
      await pipeline(src, decipher, out);
    }
  } catch (err) {
    await rm(destPath, { force: true }).catch(() => {});
    throw err;
  }
}
