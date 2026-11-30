import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = resolve(import.meta.dirname, "..");

test("jarvy-node.mjs bundle omits root package.json version so UI/server releases keep identical SHA-256", () => {
  const pkgVersion = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version;
  const bundlePath = resolve(ROOT, "dist/server/jarvy-node.mjs");
  const content = readFileSync(bundlePath, "utf8");
  assert.ok(content.startsWith("#!/usr/bin/env node\n"), "bundle should have node shebang");
  assert.equal(content.includes(`"${pkgVersion}"`), false, "bundle must not bake root package.json version");
  assert.equal(content.includes("@goodfish/jarvy-node"), false, "bundle must not reference retired npm package");

  const hashBefore = createHash("sha256").update(content).digest("hex");
  execFileSync(process.execPath, [resolve(ROOT, "scripts/bundle-server.mjs")], { cwd: ROOT, stdio: "pipe" });
  const hashAfter = createHash("sha256").update(readFileSync(bundlePath)).digest("hex");
  assert.equal(hashAfter, hashBefore, "repeated bundle build must be bit-for-bit deterministic");
});

test("updateStandaloneNodeBundle returns updated=false on 304 Not Modified without downloading body", async () => {
  const { updateStandaloneNodeBundle } = await import("../.test-dist/connect/updater.js");
  const updaterPath = resolve(ROOT, ".test-dist/connect/updater.js");
  const expectedSha = createHash("sha256").update(readFileSync(updaterPath)).digest("hex");

  let seenIfNoneMatch = "";
  let seenAuth = "";
  const srv = createServer((req, res) => {
    seenIfNoneMatch = String(req.headers["if-none-match"] ?? "");
    seenAuth = String(req.headers.authorization ?? "");
    if (req.url === "/api/devices/node.mjs" && seenIfNoneMatch === `"${expectedSha}"`) {
      res.writeHead(304, { "X-Node-Sha256": expectedSha, "X-Node-Version": "99.0.0", ETag: `"${expectedSha}"` });
      res.end();
      return;
    }
    res.writeHead(500);
    res.end("unexpected");
  });
  await new Promise(ok => srv.listen(0, "127.0.0.1", ok));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const result = await updateStandaloneNodeBundle(baseUrl, { ca: null }, "tok_test", false);
    assert.equal(seenAuth, "Device tok_test");
    assert.equal(seenIfNoneMatch, `"${expectedSha}"`);
    assert.equal(result.updated, false);
    assert.equal(result.version, "99.0.0");
  } finally {
    await new Promise(ok => srv.close(ok));
  }
});
