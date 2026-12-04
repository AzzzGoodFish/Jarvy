import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  decryptFileEnvelope,
  encryptEnvelope,
  encryptFileEnvelope,
  encryptFileEnvelopeToFile,
  hashFileSha256,
} from "../.test-dist/server/infra/cloud/crypto.js";
import {
  applyCloudStateToDisk,
  cleanupStaleCloudTempFiles,
} from "../.test-dist/server/infra/cloud/restore.js";
import { S3Client } from "../.test-dist/server/infra/cloud/s3-client.js";
import { sqliteFileStamp } from "../.test-dist/server/infra/storage/snapshot.js";
import { ComputePool } from "../.test-dist/server/service/bot/compute-pool.js";

test("decryptFileEnvelope streams compressed, raw, and empty files and rejects tampered tags", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvy-cloud-crypto-"));
  try {
    const key = randomBytes(32);
    const srcPlain = join(dir, "plain.bin");
    const sample = Buffer.concat([
      Buffer.from("SQLite format 3\0"),
      Buffer.from("Jarvy streaming restore payload\n".repeat(4000), "utf8"),
    ]);
    await writeFile(srcPlain, sample);

    // 1. Compressed round-trip via encryptFileEnvelopeToFile -> decryptFileEnvelope (with SHA-256 verification)
    const encGzPath = join(dir, "hist.enc");
    const outGzPath = join(dir, "hist.out");
    const encMeta = await encryptFileEnvelopeToFile(srcPlain, encGzPath, key, "bots/b1/history-r1.db.enc", true);
    assert.equal(encMeta.sha256, await hashFileSha256(encGzPath));
    assert.equal(encMeta.size, (await readFile(encGzPath)).length);
    await decryptFileEnvelope(encGzPath, outGzPath, key, "bots/b1/history-r1.db.enc");
    assert.deepEqual(await readFile(outGzPath), sample);
    const encGz = await readFile(encGzPath);

    // 2. Uncompressed round-trip
    const encRaw = await encryptFileEnvelope(srcPlain, key, "db/raw.enc", false);
    const encRawPath = join(dir, "raw.enc");
    const outRawPath = join(dir, "raw.out");
    await writeFile(encRawPath, encRaw);
    await decryptFileEnvelope(encRawPath, outRawPath, key, "db/raw.enc");
    assert.deepEqual(await readFile(outRawPath), sample);

    // 3. Empty file round-trip
    const encEmpty = encryptEnvelope(Buffer.alloc(0), key, "empty.enc", false);
    const encEmptyPath = join(dir, "empty.enc");
    const outEmptyPath = join(dir, "empty.out");
    await writeFile(encEmptyPath, encEmpty);
    await decryptFileEnvelope(encEmptyPath, outEmptyPath, key, "empty.enc");
    assert.equal((await readFile(outEmptyPath)).length, 0);

    // 4. Tampered auth tag fails and removes destination file
    const tampered = Buffer.from(encGz);
    tampered[tampered.length - 1] ^= 0xff;
    const tamperedPath = join(dir, "tampered.enc");
    const badOutPath = join(dir, "tampered.out");
    await writeFile(tamperedPath, tampered);
    await assert.rejects(() => decryptFileEnvelope(tamperedPath, badOutPath, key, "bots/b1/history-r1.db.enc"));
    assert.equal(existsSync(badOutPath), false);

    // 5. Wrong AAD (objectKey) fails and removes destination file
    await assert.rejects(() => decryptFileEnvelope(encGzPath, badOutPath, key, "bots/b1/wrong-key.enc"));
    assert.equal(existsSync(badOutPath), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("applyCloudStateToDisk streams restores, skips matching SHA-256 files, and cleans stale temp files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvy-cloud-restore-"));
  try {
    const key = randomBytes(32);
    const dbBytes = Buffer.from("main-sqlite-content-v1".repeat(500), "utf8");
    const histBytes = Buffer.from("bot-history-content-v1".repeat(2000), "utf8");
    const sessBytes = Buffer.from('{"type":"session","id":"s1"}\n', "utf8");

    const tmpDb = join(dir, "seed-db.bin");
    const tmpHist = join(dir, "seed-hist.bin");
    const tmpSess = join(dir, "seed-sess.jsonl");
    await writeFile(tmpDb, dbBytes);
    await writeFile(tmpHist, histBytes);
    await writeFile(tmpSess, sessBytes);

    const dbHash = await hashFileSha256(tmpDb);
    const histHash = await hashFileSha256(tmpHist);
    const sessHash = await hashFileSha256(tmpSess);

    const objects = new Map([
      ["p/db/jarvy-e1-r2.db.enc", await encryptFileEnvelope(tmpDb, key, "p/db/jarvy-e1-r2.db.enc", true)],
      ["p/bots/bot-1/history-r1.db.enc", await encryptFileEnvelope(tmpHist, key, "p/bots/bot-1/history-r1.db.enc", true)],
      ["p/bots/bot-1/sessions/s1.jsonl.enc", encryptEnvelope(sessBytes, key, "p/bots/bot-1/sessions/s1.jsonl.enc", true)],
    ]);

    const calls = { getToFile: [], get: [] };
    const fakeS3 = {
      async getToFile(objectKey, destPath) {
        calls.getToFile.push(objectKey);
        const body = objects.get(objectKey);
        if (!body) return null;
        await writeFile(destPath, body);
        return { etag: "e1", size: body.length };
      },
      async get(objectKey) {
        calls.get.push(objectKey);
        const body = objects.get(objectKey);
        if (!body) return null;
        return { body, etag: "e1", size: body.length };
      },
    };

    const dataDir = join(dir, "data");
    const cloudState = {
      version: 1,
      epoch: 1,
      updatedAt: Date.now(),
      dbKey: "p/db/jarvy-e1-r2.db.enc",
      dbHash,
      dbRev: 2,
      bots: {
        "bot-1": {
          historyKey: "p/bots/bot-1/history-r1.db.enc",
          historyHash: histHash,
          historyRev: 1,
          sessions: {
            "s1.jsonl": { key: "p/bots/bot-1/sessions/s1.jsonl.enc", sha256: sessHash },
          },
        },
      },
    };

    // First restore populates empty dataDir via streaming getToFile
    await applyCloudStateToDisk({ s3: fakeS3, key, prefix: "p/", dataDir, cloudState });
    assert.deepEqual(calls.getToFile, ["p/db/jarvy-e1-r2.db.enc", "p/bots/bot-1/history-r1.db.enc"]);
    assert.deepEqual(calls.get, ["p/bots/bot-1/sessions/s1.jsonl.enc"]);
    assert.deepEqual(await readFile(join(dataDir, "jarvy.db")), dbBytes);
    assert.deepEqual(await readFile(join(dataDir, "bots", "bot-1", "history.db")), histBytes);
    assert.deepEqual(await readFile(join(dataDir, "bots", "bot-1", "agent", "pi", "sessions", "s1.jsonl")), sessBytes);

    // Second restore with identical local files skips ALL downloads
    calls.getToFile.length = 0;
    calls.get.length = 0;
    await applyCloudStateToDisk({ s3: fakeS3, key, prefix: "p/", dataDir, cloudState });
    assert.deepEqual(calls.getToFile, []);
    assert.deepEqual(calls.get, []);

    // Non-empty WAL forces re-download of jarvy.db even if main file hash matches
    await writeFile(join(dataDir, "jarvy.db-wal"), Buffer.from("dirty-wal"));
    await applyCloudStateToDisk({ s3: fakeS3, key, prefix: "p/", dataDir, cloudState });
    assert.deepEqual(calls.getToFile, ["p/db/jarvy-e1-r2.db.enc"]);
    assert.equal(existsSync(join(dataDir, "jarvy.db-wal")), false);

    // Stale temp file cleanup removes leftovers without touching live DBs
    const staleDb = join(dataDir, ".cloud-db-12345.sqlite");
    const staleHist = join(dataDir, ".cloud-hist-bot-1-12345.sqlite");
    const stalePart = join(dataDir, "bots", "bot-1", "history.db.restore.part");
    await writeFile(staleDb, "stale");
    await writeFile(staleHist, "stale");
    await writeFile(stalePart, "stale");
    await cleanupStaleCloudTempFiles(dataDir);
    assert.equal(existsSync(staleDb), false);
    assert.equal(existsSync(staleHist), false);
    assert.equal(existsSync(stalePart), false);
    assert.equal(existsSync(join(dataDir, "jarvy.db")), true);
    assert.equal(existsSync(join(dataDir, "bots", "bot-1", "history.db")), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ComputePool caches warm running placements and invalidates on disconnect or transport errors", async () => {
  const rpcCalls = [];
  let online = true;
  let readShouldFailTransport = false;

  const links = {
    sandboxNodes: () => (online ? [{
      id: "node-1",
      name: "workstation",
      sandbox: { cpus: 8, memory: 16384, maxContainers: 4, activeContainers: 0, activeVms: 0 },
    }] : []),
    online: id => online && id === "node-1",
    paused: () => false,
    async callRpc(deviceId, op, params) {
      rpcCalls.push({ deviceId, op, params });
      if (op === "vm_ensure") {
        return { state: "running", container: params.domain, ip: "10.0.0.2", image: "jarvy-vm" };
      }
      return { skipped: true, rev: 1, recovered: 0 };
    },
    remoteContainerEnvironment() {
      return {
        id: "env-1",
        kind: "computer",
        local: false,
        cwd: "/workspace",
        async exec() { return { stdout: "ok", stderr: "", exitCode: 0 }; },
        async readFile() {
          if (readShouldFailTransport) throw new Error("Connection closed unexpectedly");
          return Buffer.from("hello");
        },
        async head() { return Buffer.from("hello"); },
        async readRange() { return Buffer.from("hello"); },
        async writeFile() {},
        async appendFile() {},
        async mkdir() {},
        async exists() { return true; },
        async fileSize() { return 5; },
        async close() {},
      };
    },
  };

  const pool = new ComputePool({
    links,
    cloud: null,
    botName: () => "Jarvy",
    changed: () => {},
    log: () => {},
  });

  const record = {
    id: "env-1",
    name: "Sandbox",
    kind: "computer",
    spec: { type: "vm" },
  };

  const env = pool.environment("bot-1234567890", record);
  // First read triggers cold vm_ensure once
  assert.equal((await env.readFile("/workspace/a.txt")).toString("utf8"), "hello");
  assert.equal(rpcCalls.filter(c => c.op === "vm_ensure").length, 1);

  // Subsequent reads and exec reuse warm placement with ZERO additional vm_ensure RPCs
  assert.equal((await env.readFile("/workspace/b.txt")).toString("utf8"), "hello");
  assert.equal((await env.exec("echo hi", {})).exitCode, 0);
  assert.equal(rpcCalls.filter(c => c.op === "vm_ensure").length, 1);

  // Transport error invalidates cached placement so next call re-ensures
  readShouldFailTransport = true;
  await assert.rejects(() => env.readFile("/workspace/c.txt"), /Connection closed/);
  readShouldFailTransport = false;
  assert.equal((await env.readFile("/workspace/c.txt")).toString("utf8"), "hello");
  assert.equal(rpcCalls.filter(c => c.op === "vm_ensure").length, 2);

  // Node disconnect clears cached placement
  pool.nodeDisconnected("node-1");
  assert.equal((await env.readFile("/workspace/d.txt")).toString("utf8"), "hello");
  assert.equal(rpcCalls.filter(c => c.op === "vm_ensure").length, 3);

  await pool.close();
});

test("S3Client.putFile streams payloads with SigV4 headers and sqliteFileStamp tracks WAL updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvy-s3-putfile-"));
  const received = new Map();
  let lastHeaders = null;
  let forceStatus = 200;
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      lastHeaders = req.headers;
      if (forceStatus !== 200) {
        res.writeHead(forceStatus, { "content-type": "application/xml" });
        res.end("<Error><Code>SlowDown</Code><Message>try later</Message></Error>");
        return;
      }
      received.set(req.url, Buffer.concat(chunks));
      res.writeHead(200, { etag: '"streamed-etag-1"' });
      res.end();
    });
  });
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  try {
    const payload = randomBytes(256 * 1024 + 37);
    const filePath = join(dir, "upload.enc");
    await writeFile(filePath, payload);
    const sha = await hashFileSha256(filePath);

    const s3 = new S3Client({
      bucket: "test-bucket",
      endpoint: `http://127.0.0.1:${port}`,
      region: "auto",
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "SECRET_TEST",
      pathStyle: true,
    });

    const out = await s3.putFile("bots/b1/history-r1.db.enc", filePath, payload.length, sha);
    assert.equal(out.etag, '"streamed-etag-1"');
    assert.equal(lastHeaders["content-length"], String(payload.length));
    assert.equal(lastHeaders["x-amz-content-sha256"], sha);
    assert.deepEqual(received.get("/test-bucket/bots/b1/history-r1.db.enc"), payload);

    forceStatus = 503;
    await assert.rejects(() => s3.putFile("bots/b1/history-r2.db.enc", filePath, payload.length, sha), /503 SlowDown/);

    // sqliteFileStamp changes when -wal sidecar is created or appended
    const dbPath = join(dir, "history.db");
    await writeFile(dbPath, "base");
    const stamp1 = await sqliteFileStamp(dbPath);
    assert.equal(await sqliteFileStamp(dbPath), stamp1);
    await writeFile(`${dbPath}-wal`, "wal-frame-1");
    const stamp2 = await sqliteFileStamp(dbPath);
    assert.notEqual(stamp2, stamp1);
    await writeFile(`${dbPath}-wal`, "wal-frame-1-and-2");
    const stamp3 = await sqliteFileStamp(dbPath);
    assert.notEqual(stamp3, stamp2);
  } finally {
    await new Promise(resolve => srv.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
