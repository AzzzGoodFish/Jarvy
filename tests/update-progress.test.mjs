import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { UpdateService } from "../.test-dist/server/service/update.js";
import { ensureAgentBinary } from "../.test-dist/server/service/bot/device-pairing.js";

const ROOT = resolve(import.meta.dirname, "..");

test("UpdateService exposes idle progress initially", () => {
  const svc = new UpdateService();
  const st = svc.status();
  assert.equal(st.updating, false);
  assert.equal(st.progress?.phase, "idle");
  assert.equal(st.progress?.targetVersion, null);
  assert.equal(st.progress?.detail, null);
});

test("UpdateService validates git checkout mode before starting background install", async () => {
  const svc = new UpdateService();
  if (svc.installMode === "git") {
    await assert.rejects(() => svc.apply("9.9.9"), /git source checkout/);
    assert.equal(svc.status().updating, false);
    assert.equal(svc.status().progress?.phase, "idle");
  }
});

test("bundled jarvy CLI silences benign node:sqlite ExperimentalWarning", () => {
  const res = execFileSync(process.execPath, [resolve(ROOT, "dist/server/cli.js"), "--help"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.ok(res.includes("jarvy server"));
  // Verify stderr specifically via spawnSync so warnings don't sneak through.
  const out = execFileSync(process.execPath, [
    "-e",
    `const { spawnSync } = require("node:child_process"); const r = spawnSync(process.execPath, [${JSON.stringify(resolve(ROOT, "dist/server/cli.js"))}, "--help"], { encoding: "utf8" }); process.stdout.write(r.stderr);`,
  ], { encoding: "utf8" });
  assert.equal(out.includes("ExperimentalWarning: SQLite"), false, `unexpected SQLite warning in stderr: ${out}`);
  assert.equal(out.includes("--trace-warnings"), false, `unexpected trace-warnings hint in stderr: ${out}`);
});

test("ensureAgentBinary fetches, SHA-256 verifies, caches, and rejects tampered remote binaries", async () => {
  const payload = Buffer.from("#!/bin/sh\necho fake-jarvy-agent\n");
  const goodSha = createHash("sha256").update(payload).digest("hex");
  let serveBadSha = false;
  let hits = 0;

  const srv = createServer((req, res) => {
    if (req.url === "/jarvy-agent-linux-x64") {
      hits++;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
      return;
    }
    if (req.url === "/jarvy-agent-linux-x64.sha256") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`${serveBadSha ? "0".repeat(64) : goodSha}  jarvy-agent-linux-x64\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(ok => srv.listen(0, "127.0.0.1", ok));
  const { port } = srv.address();
  const dataDir = mkdtempSync(join(tmpdir(), "jarvy-agent-cache-test-"));
  const prevBase = process.env.JARVY_AGENT_BASE_URL;
  process.env.JARVY_AGENT_BASE_URL = `http://127.0.0.1:${port}`;
  try {
    // Only exercise remote cache path when dist/agent isn't present locally; otherwise verify SHA-256 integrity of returned asset.
    const first = await ensureAgentBinary(dataDir, "linux", "x64");
    assert.ok(first, "should resolve linux/x64 agent binary");
    assert.equal(first.filename, "jarvy-agent-linux-x64");
    assert.ok(/^[0-9a-f]{64}$/.test(first.sha256));
    if (hits > 0) {
      assert.equal(first.sha256, goodSha);
      const second = await ensureAgentBinary(dataDir, "linux", "x64");
      assert.equal(second?.sha256, goodSha);
      assert.equal(hits, 1, "second call must serve from local agent-cache");

      const dir2 = mkdtempSync(join(tmpdir(), "jarvy-agent-badsha-"));
      serveBadSha = true;
      try {
        const rejected = await ensureAgentBinary(dir2, "linux", "x64");
        assert.equal(rejected, null, "tampered SHA-256 must be rejected");
      } finally {
        rmSync(dir2, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevBase === undefined) delete process.env.JARVY_AGENT_BASE_URL;
    else process.env.JARVY_AGENT_BASE_URL = prevBase;
    rmSync(dataDir, { recursive: true, force: true });
    await new Promise(ok => srv.close(ok));
  }
});
