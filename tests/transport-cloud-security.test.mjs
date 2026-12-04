import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer as createHttpsServer } from "node:https";
import { gzipSync } from "node:zlib";

import {
  decryptEnvelope,
  deriveBotWorkspaceKey,
  encryptEnvelope,
  isSafeCloudId,
  isValidSha256,
} from "../.test-dist/server/infra/cloud/crypto.js";
import {
  botBlobKey,
  openWorkspaceManifest,
  resolveSafeWorkspaceDest,
  safeFileMode,
} from "../.test-dist/server/infra/cloud/workspace-sync.js";
import { restoreMasterKeyFile } from "../.test-dist/server/infra/cloud/restore.js";
import { filterUpgradeResponseHeaders } from "../.test-dist/server/infra/net/proxy.js";
import { renderInstallSh, renderInstallPs1 } from "../.test-dist/server/service/bot/device-pairing.js";
import { call } from "../.test-dist/connect/connector.js";
import { makeRoot, makeServer } from "../.test-dist/server/infra/tls/x509.js";

test("P0 #3: HKDF Bot-scoped workspace keys isolate each Bot from the global cloud vault key", () => {
  const master = randomBytes(32);
  const keyA = deriveBotWorkspaceKey(master, "bot-aaa");
  const keyB = deriveBotWorkspaceKey(master, "bot-bbb");
  assert.equal(keyA.length, 32);
  assert.notEqual(keyA.toString("hex"), master.toString("hex"));
  assert.notEqual(keyA.toString("hex"), keyB.toString("hex"));

  const objKey = "workspaces/bot-aaa/manifest-r1.json.enc";
  const manifestJson = JSON.stringify({ version: 1, keyScope: "bot-v2", botId: "bot-aaa", rev: 1, updatedAt: 1, digest: "d", files: [] });
  const envV2 = encryptEnvelope(Buffer.from(manifestJson), keyA, objKey, true);

  // Global key and Bot B key CANNOT decrypt Bot A's v2 manifest
  assert.throws(() => decryptEnvelope(envV2, master, objKey));
  assert.throws(() => decryptEnvelope(envV2, keyB, objKey));
  const openedV2 = openWorkspaceManifest(envV2, master, "bot-aaa", objKey);
  assert.equal(openedV2.legacy, false);
  assert.equal(openedV2.manifest.botId, "bot-aaa");

  // Legacy global-key manifest still opens on server with legacy=true for transparent migration
  const envLegacy = encryptEnvelope(Buffer.from(manifestJson), master, objKey, true);
  const openedLegacy = openWorkspaceManifest(envLegacy, master, "bot-aaa", objKey);
  assert.equal(openedLegacy.legacy, true);

  // Invalid sha256 or botId rejected before S3 key interpolation
  assert.equal(isSafeCloudId("../evil"), false);
  assert.equal(isValidSha256("../../meta/master-key"), false);
  assert.throws(() => botBlobKey("p/", "bot-aaa", "../../etc/passwd"));
});

test("P1 #12: cloud restore blocks installationId traversal, workspace traversal, symlinks, and setuid modes", async () => {
  const dummyS3 = { get: async () => null };
  await assert.rejects(() => restoreMasterKeyFile(dummyS3, randomBytes(32), "", "../escape", true), /Invalid installationId/);

  const root = mkdtempSync(join(tmpdir(), "jarvy-ws-safe-"));
  const outside = mkdtempSync(join(tmpdir(), "jarvy-ws-outside-"));
  try {
    mkdirSync(join(root, "normal"), { recursive: true });
    symlinkSync(outside, join(root, "symdir"));
    symlinkSync(join(outside, "pwned"), join(root, "normal", "symlink.txt"));

    assert.equal(await resolveSafeWorkspaceDest(root, "/etc/passwd"), null);
    assert.equal(await resolveSafeWorkspaceDest(root, "../escape.txt"), null);
    assert.equal(await resolveSafeWorkspaceDest(root, "a\\b.txt"), null);
    assert.equal(await resolveSafeWorkspaceDest(root, "C:evil.txt"), null);
    assert.equal(await resolveSafeWorkspaceDest(root, "symdir/evil.txt"), null);
    assert.equal(await resolveSafeWorkspaceDest(root, "normal/symlink.txt"), null);
    assert.ok(await resolveSafeWorkspaceDest(root, "normal/safe.txt"));

    assert.equal(safeFileMode(0o4777), 0o755);
    assert.equal(safeFileMode(0o2666), 0o644);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("cloud envelope rejects unknown flags byte", () => {
  const key = randomBytes(32);
  const env = encryptEnvelope(Buffer.from("hello world ".repeat(20)), key, "obj/test", true);
  // Flip bit 1 (0x02) in flags byte
  const tampered = Buffer.from(env);
  tampered[4] = tampered[4] | 0x02;
  assert.throws(() => decryptEnvelope(tampered, key, "obj/test"), /Unsupported cloud envelope flags/);
  // Sanity: gzip payload still works normally
  assert.ok(gzipSync(Buffer.from("ok")).length > 0);
});

test("P1 #11: published-port WS 101 response filter strips Jarvy session cookies while keeping app cookies", () => {
  const raw = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Accept: abc123==",
    "Set-Cookie: jarvy_session_deadbeef_tls=attacker; Path=/; HttpOnly",
    "set-cookie: app_pref=dark; Path=/",
    "Set-Cookie: jarvy_session_12345=evil; Path=/",
  ].join("\r\n");

  const filtered = filterUpgradeResponseHeaders(raw, name => !name.startsWith("jarvy_session_"));
  assert.ok(!filtered.includes("jarvy_session_deadbeef_tls"));
  assert.ok(!filtered.includes("jarvy_session_12345"));
  assert.ok(filtered.includes("app_pref=dark"));
  assert.ok(filtered.includes("Sec-WebSocket-Accept: abc123=="));
});

test("P0 #4: connector refuses untrusted self-signed HTTPS when trust.ca is null and verifies when pinned", async () => {
  const root = makeRoot("jarvy-test");
  const leaf = makeServer(root, ["127.0.0.1", "localhost"]);
  const srv = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  const baseUrl = `https://127.0.0.1:${port}`;
  try {
    // Previously `ca: null` silently set `rejectUnauthorized: false`! Now it MUST reject self-signed certs.
    await assert.rejects(() => call(baseUrl, { ca: null }, "GET", "/api/me"));
    // With pinned root CA, request succeeds cleanly
    const res = await call(baseUrl, { ca: root.certPem }, "GET", "/api/me");
    assert.equal(res.status, 200);
  } finally {
    srv.close();
  }
});

test("P0 #4: one-line installers verify root certificate fingerprint and pass pairing token in header", () => {
  const sh = renderInstallSh();
  assert.ok(sh.includes("--cacert"));
  assert.ok(sh.includes("X-Pairing-Token:"));
  assert.ok(sh.includes("fingerprint mismatch"));
  assert.ok(!sh.includes("&token="));

  const ps1 = renderInstallPs1();
  assert.ok(ps1.includes("--cacert"));
  assert.ok(ps1.includes("--ssl-no-revoke"));
  assert.ok(ps1.includes("$LASTEXITCODE"));
  assert.ok(ps1.includes("X-Pairing-Token:"));
  assert.ok(ps1.includes("fingerprint mismatch"));
  assert.ok(!ps1.includes("&token="));
});
