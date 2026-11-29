import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Application } from "../.test-dist/server/application.js";
import { createJarvyServer } from "../.test-dist/server/api/server.js";
import { makeRoot, makeServer } from "../.test-dist/server/infra/tls/x509.js";
import { API_GATE_HEADER, loadOrCreateApiGateKey, rotateApiGateKey, verifyApiGateKey } from "../.test-dist/server/service/account/gate.js";
import { call } from "../.test-dist/connect/connector.js";
import { DesktopBridge, BRIDGE_HEADER } from "../.test-dist/desktop-bridge/bridge.js";

test("Stealth API gate key file creation, 0600 permissions, rotation, and constant-time verification", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvy-gate-key-"));
  try {
    const first = loadOrCreateApiGateKey(dir);
    assert.equal(first.created, true);
    assert.ok(first.key.startsWith("jvy_gate_"));
    assert.equal(statSync(first.path).mode & 0o777, 0o600);

    const second = loadOrCreateApiGateKey(dir);
    assert.equal(second.created, false);
    assert.equal(second.key, first.key);

    assert.equal(verifyApiGateKey(first.key, first.key), true);
    assert.equal(verifyApiGateKey("wrong-key", first.key), false);
    assert.equal(verifyApiGateKey(undefined, first.key), false);

    const rotated = rotateApiGateKey(dir);
    assert.notEqual(rotated.key, first.key);
    assert.equal(verifyApiGateKey(rotated.key, rotated.key), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("End-to-end: --no-web --tls-only --api-gate hides server from scanners while DesktopBridge serves bundled UI and proxies auth", async () => {
  const prevGeo = process.env.JARVY_DISABLE_GEOIP;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.JARVY_DISABLE_GEOIP = "1";
  const dir = mkdtempSync(join(tmpdir(), "jarvy-e2e-gate-"));
  process.env.XDG_CONFIG_HOME = join(dir, "xdg");

  const webDir = join(dir, "bundled-web");
  mkdirSync(join(webDir, "assets"), { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<!doctype html><html><body><div id='app'>Jarvy Offline UI</div></body></html>");
  writeFileSync(join(webDir, "assets", "app.js"), "console.log('ok');");

  const app = await Application.open(dir, { startCloudSync: false });
  let server = null;
  let bridge = null;
  try {
    app.store.account.initialize("owner_gate", "UltraStrong!Pass2026#");
    const gate = loadOrCreateApiGateKey(dir);
    app.account.setRuntimeSecurityFlags({ tlsOnly: true, noWeb: true, apiGate: true, localWebPort: null, trustProxy: false });

    const root = makeRoot("jarvy-gate-test");
    const leaf = makeServer(root, ["127.0.0.1", "localhost"]);
    server = createJarvyServer(app, null, { key: leaf.keyPem, cert: leaf.certPem }, {
      tlsOnly: true,
      noWeb: true,
      apiGateKey: gate.key,
    });

    // Listen on an ephemeral port via a quick free port probe or fixed high test port
    const port = 28000 + Math.floor(Math.random() * 10000);
    await server.listen(port, "127.0.0.1");
    const remoteOrigin = `https://127.0.0.1:${port}`;

    // 1. Scanner WITHOUT X-Jarvy-Gate gets featureless 404 on ALL routes (including /api/login & root.crt)
    for (const [method, path, body] of [
      ["GET", "/", undefined],
      ["GET", "/api/me", undefined],
      ["GET", "/api/connection/root.crt", undefined],
      ["POST", "/api/login", JSON.stringify({ username: "owner_gate", password: "UltraStrong!Pass2026#" })],
    ]) {
      const res = await call(remoteOrigin, { ca: root.certPem }, method, path, body ? { body } : {});
      assert.equal(res.status, 404, `expected 404 without gate for ${method} ${path}, got ${res.status}`);
      assert.equal(res.body.toString("utf8"), "Not Found");
    }

    // Wrong gate key also returns bare 404
    const badGate = await call(remoteOrigin, { ca: root.certPem, gateKey: "jvy_gate_wrong" }, "GET", "/api/me");
    assert.equal(badGate.status, 404);

    // 2. Start DesktopBridge pointing at the --no-web --api-gate HTTPS server
    bridge = new DesktopBridge({ webDir, server: remoteOrigin, ca: root.certPem, gateKey: gate.key });
    const bridgeOrigin = await bridge.start();

    // Another local process WITHOUT X-Jarvy-Bridge is blocked with 403
    const unauthLocal = await fetch(`${bridgeOrigin}/`);
    assert.equal(unauthLocal.status, 403);
    const unauthLocalApi = await fetch(`${bridgeOrigin}/api/me`);
    assert.equal(unauthLocalApi.status, 403);

    // Electron BrowserWindow WITH X-Jarvy-Bridge receives bundled local HTML even though server has --no-web!
    const htmlRes = await fetch(`${bridgeOrigin}/`, { headers: { [BRIDGE_HEADER]: bridge.secret } });
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Jarvy Offline UI/);

    // Static assets served locally + SPA fallback works
    const jsRes = await fetch(`${bridgeOrigin}/assets/app.js`, { headers: { [BRIDGE_HEADER]: bridge.secret } });
    assert.equal(jsRes.status, 200);
    assert.match(await jsRes.text(), /console\.log/);

    // Login through bridge -> injects X-Jarvy-Gate, rewrites Origin, verifies pinned TLS, strips ; Secure on loopback hop
    const loginRes = await fetch(`${bridgeOrigin}/api/login`, {
      method: "POST",
      headers: {
        [BRIDGE_HEADER]: bridge.secret,
        "Content-Type": "application/json",
        Origin: bridgeOrigin,
      },
      body: JSON.stringify({ username: "owner_gate", password: "UltraStrong!Pass2026#" }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.equal(loginBody.username, "owner_gate");
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /jarvy_session_[a-f0-9]+_tls=/);
    assert.ok(!/;\s*secure\b/i.test(setCookie), "loopback hop strips Secure so Chromium stores the _tls cookie cleanly");
    const cookiePair = setCookie.split(";")[0];

    // Authenticated /api/me and /api/security work seamlessly through DesktopBridge
    const meRes = await fetch(`${bridgeOrigin}/api/me`, {
      headers: { [BRIDGE_HEADER]: bridge.secret, Cookie: cookiePair },
    });
    assert.equal(meRes.status, 200);
    assert.deepEqual(await meRes.json(), { username: "owner_gate" });

    const secRes = await fetch(`${bridgeOrigin}/api/security`, {
      headers: { [BRIDGE_HEADER]: bridge.secret, Cookie: cookiePair },
    });
    assert.equal(secRes.status, 200);
    const secBody = await secRes.json();
    assert.equal(secBody.apiGate, true);
    assert.equal(secBody.noWeb, true);
    assert.equal(secBody.tlsOnly, true);
    assert.ok(secBody.recentEvents.some(ev => ev.kind === "gate_denied"));
  } finally {
    bridge?.close();
    server?.close();
    await app.close();
    if (prevGeo === undefined) delete process.env.JARVY_DISABLE_GEOIP; else process.env.JARVY_DISABLE_GEOIP = prevGeo;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: real jarvy server run --no-web --api-gate creates api-gate.key inside --data-dir and gates requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvy-cli-gate-"));
  const dataDir = join(dir, "data");
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(dir, "xdg");
  let child = null;
  try {
    // Initialize owner account in dataDir so server run starts non-interactively.
    const app = await Application.open(dataDir, { startCloudSync: false });
    try {
      app.store.account.initialize("cli_gate_owner", "UltraStrong!Pass2026#");
    } finally {
      await app.close();
    }

    const freePort = await new Promise((resolvePort, rejectPort) => {
      const probe = createNetServer();
      probe.once("error", rejectPort);
      probe.listen(0, "127.0.0.1", () => {
        const addr = probe.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        probe.close(() => resolvePort(port));
      });
    });

    child = spawn(process.execPath, [
      join(process.cwd(), "dist/server/cli.js"),
      "server", "run",
      "--host", "127.0.0.1",
      "--port", String(freePort),
      "--data-dir", dataDir,
      "--no-web",
      "--api-gate",
    ], {
      env: { ...process.env, XDG_CONFIG_HOME: join(dir, "xdg"), JARVY_DISABLE_GEOIP: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let logs = "";
    await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error(`Server did not start in time:\n${logs}`)), 15_000);
      const onData = chunk => {
        logs += chunk.toString("utf8");
        if (logs.includes("Jarvy server running at")) {
          clearTimeout(timer);
          resolveReady();
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.once("exit", code => {
        clearTimeout(timer);
        rejectReady(new Error(`Server exited early with code ${code}:\n${logs}`));
      });
    });

    const keyPath = join(dataDir, "api-gate.key");
    const gateKey = readFileSync(keyPath, "utf8").trim();
    assert.match(gateKey, /^jvy_gate_[A-Za-z0-9_-]{32,}$/);
    assert.equal(statSync(keyPath).mode & 0o777, 0o600);

    const ungated = await fetch(`http://127.0.0.1:${freePort}/api/me`);
    assert.equal(ungated.status, 404);

    const gatedMe = await fetch(`http://127.0.0.1:${freePort}/api/me`, {
      headers: { [API_GATE_HEADER]: gateKey },
    });
    assert.equal(gatedMe.status, 401);

    const gatedRoot = await fetch(`http://127.0.0.1:${freePort}/`, {
      headers: { [API_GATE_HEADER]: gateKey },
    });
    assert.equal(gatedRoot.status, 404);
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise(resolveExit => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolveExit(); }, 5000);
        child.once("exit", () => { clearTimeout(timer); resolveExit(); });
      });
    }
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  }
});
