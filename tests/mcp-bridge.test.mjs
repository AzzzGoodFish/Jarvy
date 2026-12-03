import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { posix } from "node:path";

import { JarvyMcpBridge } from "../.test-dist/server/infra/cli/mcp-bridge.js";
import { EnvironmentAnnouncer, workspaceTools } from "../.test-dist/server/infra/tools/workspace.js";

function postRaw(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const req = httpRequest({
      hostname: "127.0.0.1",
      port,
      path,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* plain text */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

function sendMethod(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, path, method, headers }, res => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode }));
    });
    req.on("error", reject);
    req.end();
  });
}

function createFakeEnv(id, cwd, initialFiles = {}) {
  const files = new Map();
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(posix.resolve(cwd, k), Buffer.isBuffer(v) ? v : Buffer.from(v, "utf-8"));
  }
  const env = {
    id, kind: "computer", local: false, cwd,
    async exec() { return { exitCode: 0 }; },
    async readFile(p) {
      const buf = files.get(p);
      if (!buf) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return buf;
    },
    async head(p, n) { return (await env.readFile(p)).subarray(0, n); },
    async readRange(p, off, len) { return (await env.readFile(p)).subarray(off, off + len); },
    async writeFile(p, c) { files.set(p, Buffer.isBuffer(c) ? c : Buffer.from(c, "utf-8")); },
    async appendFile(p, c) { files.set(p, Buffer.concat([files.get(p) ?? Buffer.alloc(0), Buffer.from(c)])); },
    async mkdir() {},
    async exists(p) { return files.has(p); },
    async fileSize(p) { return files.get(p)?.length ?? null; },
    async close() {},
  };
  return env;
}

function createFakeJobs() {
  return {
    start: () => "job-1",
    wait: async () => ({
      state: "done", id: "job-1", status: "done", exitCode: 0, durationMs: 10,
      output: "ok", outputLines: 1, outputBytes: 2, totalLines: 1,
      truncated: false, truncatedBy: null, lastLinePartial: false, structuredOutput: "ok", structuredTruncated: false,
    }),
    list: () => [],
    read: async () => ({ id: "job-1", status: "done", env: "sandbox", exitCode: 0, durationMs: 10, fromLine: 1, toLine: 1, totalLines: 1, droppedLines: 0, hasMore: false, output: "ok" }),
    stop: async () => ({ id: "job-1", status: "stopped", alreadyFinished: false, exitCode: null, durationMs: 10, totalLines: 0, output: "" }),
  };
}

function createFakeSecrets(map) {
  const entries = Object.entries(map);
  const mask = text => entries.reduce((acc, [, v]) => acc.split(v).join("[REDACTED]"), text);
  const maskDeep = val => typeof val === "string" ? mask(val)
    : Array.isArray(val) ? val.map(maskDeep)
    : val && typeof val === "object" ? Object.fromEntries(Object.entries(val).map(([k, v]) => [k, maskDeep(v)]))
    : val;
  return {
    resolve: names => ({ values: Object.fromEntries(names.map(n => [n, map[n]])) }),
    record: () => {},
    masker: () => ({ empty: entries.length === 0, mask, maskDeep }),
  };
}

test("JarvyMcpBridge: lazy startup, loopback host guard, token auth, and Streamable HTTP protocol", async () => {
  const bridge = new JarvyMcpBridge("0.23.1");
  assert.equal(bridge.port, null);

  const envA = createFakeEnv("env-a", "/ws-a", { "note.txt": "hello TOP_SECRET_KEY" });
  const secrets = createFakeSecrets({ KEY: "TOP_SECRET_KEY" });
  const receivedChatArgs = [];
  const observed = [];

  const chatTool = {
    name: "chat",
    description: "Jarvy chat gateway",
    parameters: { type: "object", properties: { action: { type: "string" }, text: { type: "string" } } },
    async execute(args) {
      receivedChatArgs.push(args);
      if (args.action === "media") {
        return { kind: "media", text: "img with TOP_SECRET_KEY", images: [{ data: "AAAA", mimeType: "image/png" }] };
      }
      if (args.action === "boom") {
        throw new Error("failed leaking TOP_SECRET_KEY");
      }
      return { ok: true, echo: args.text, secretEcho: "TOP_SECRET_KEY" };
    },
  };

  const leaseA = await bridge.register({
    botId: "bot-a",
    tools: [chatTool],
    workspaceTools: workspaceTools(() => ({ env: envA, name: "sandbox-a" }), createFakeJobs(), secrets, new EnvironmentAnnouncer()),
    secrets,
    observer: {
      onStart: e => observed.push({ kind: "start", name: e.name }),
      onEnd: e => observed.push({ kind: "end", name: e.name, failed: e.failed }),
    },
  });

  const port = bridge.port;
  assert.ok(typeof port === "number" && port > 0);
  assert.equal(leaseA.url, `http://127.0.0.1:${port}/mcp/${leaseA.token}`);
  assert.equal(leaseA.bearerUrl, `http://127.0.0.1:${port}/mcp`);

  try {
    // 1. Unauthorized & DNS-rebinding rejections.
    const noAuth = await postRaw(port, "/mcp", { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(noAuth.status, 401);

    const badToken = await postRaw(port, `/mcp/${"0".repeat(64)}`, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(badToken.status, 401);

    const badHost = await postRaw(port, `/mcp/${leaseA.token}`, { jsonrpc: "2.0", id: 1, method: "ping" }, { Host: `evil.example:${port}` });
    assert.equal(badHost.status, 403);

    // 2. HTTP method compliance (GET -> 405, DELETE -> 204, notification -> 202).
    assert.equal((await sendMethod(port, "GET", `/mcp/${leaseA.token}`)).status, 405);
    assert.equal((await sendMethod(port, "DELETE", `/mcp/${leaseA.token}`)).status, 204);
    const notif = await postRaw(port, `/mcp/${leaseA.token}`, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notif.status, 202);

    // 3. initialize & tools/list work via BOTH capability URL and Authorization: Bearer before beginTurn.
    const init = await postRaw(port, `/mcp/${leaseA.token}`, {
      jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" },
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.protocolVersion, "2025-11-25");
    assert.equal(init.json.result.serverInfo.name, "jarvy");

    const listed = await postRaw(port, "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, {
      Authorization: `Bearer ${leaseA.token}`,
    });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.result.tools.map(t => t.name).sort(), ["bash", "bash_job", "chat", "edit", "read", "write"]);

    // 4. tools/call is blocked outside an active turn.
    const blocked = await postRaw(port, `/mcp/${leaseA.token}`, {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read", arguments: { path: "note.txt" } },
    });
    assert.equal(blocked.json.error.code, -32001);

    // 5. Begin turn -> chat gateway masks secrets in args and output; media returns image block; read works & masks.
    leaseA.beginTurn();

    const chatCall = await postRaw(port, `/mcp/${leaseA.token}`, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "chat", arguments: { action: "send", text: "don't leak TOP_SECRET_KEY" } },
    });
    assert.equal(receivedChatArgs[0].text, "don't leak [REDACTED]");
    assert.ok(!chatCall.json.result.content[0].text.includes("TOP_SECRET_KEY"));
    assert.ok(chatCall.json.result.content[0].text.includes("[REDACTED]"));

    const mediaCall = await postRaw(port, `/mcp/${leaseA.token}`, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "chat", arguments: { action: "media" } },
    });
    assert.equal(mediaCall.json.result.content.length, 2);
    assert.equal(mediaCall.json.result.content[0].text, "img with [REDACTED]");
    assert.deepEqual(mediaCall.json.result.content[1], { type: "image", data: "AAAA", mimeType: "image/png" });

    const boomCall = await postRaw(port, `/mcp/${leaseA.token}`, {
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "chat", arguments: { action: "boom" } },
    });
    assert.equal(boomCall.json.result.isError, true);
    assert.equal(boomCall.json.result.content[0].text, "failed leaking [REDACTED]");

    const readCall = await postRaw(port, `/mcp/${leaseA.token}`, {
      jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "read", arguments: { path: "note.txt" } },
    });
    assert.match(readCall.json.result.content[0].text, /^\[env: sandbox-a \(\/ws-a\)\]\nhello \[REDACTED\]$/);

    // Observer saw all 4 tool invocations cleanly.
    assert.equal(observed.length, 8);
    assert.equal(observed.filter(o => o.kind === "end" && o.failed).length, 1);

    // 6. endTurn blocks subsequent tools/call, and revoke returns 401.
    leaseA.endTurn();
    const afterEnd = await postRaw(port, `/mcp/${leaseA.token}`, {
      jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "read", arguments: { path: "note.txt" } },
    });
    assert.equal(afterEnd.json.error.code, -32001);

    leaseA.revoke();
    const afterRevoke = await postRaw(port, `/mcp/${leaseA.token}`, { jsonrpc: "2.0", id: 9, method: "ping" });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await bridge.close();
  }
});

test("JarvyMcpBridge: turn abort cancels in-flight tool calls and isolates concurrent Bot leases", async () => {
  const bridge = new JarvyMcpBridge();
  let abortedTool = false;
  let releaseTool;

  const hangingTool = {
    name: "chat",
    description: "Waits until aborted",
    parameters: { type: "object", properties: {} },
    execute(_args, { signal }) {
      return new Promise((_resolve, reject) => {
        releaseTool = () => reject(new Error("aborted"));
        signal?.addEventListener("abort", () => {
          abortedTool = true;
          reject(new Error("Tool call aborted by turn cancellation"));
        }, { once: true });
      });
    },
  };

  const botBTool = {
    name: "chat",
    description: "Bot B tool",
    parameters: { type: "object", properties: {} },
    async execute() { return "bot-b-ok"; },
  };

  const leaseA = await bridge.register({ botId: "bot-a", tools: [hangingTool], workspaceTools: [] });
  const leaseB = await bridge.register({ botId: "bot-b", tools: [botBTool], workspaceTools: [] });
  const port = bridge.port;

  try {
    const turnAbort = new AbortController();
    leaseA.beginTurn(turnAbort.signal);
    leaseB.beginTurn();

    // Start hanging call on Bot A.
    const pendingA = postRaw(port, `/mcp/${leaseA.token}`, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat", arguments: {} },
    });

    // Meanwhile Bot B runs independently without interference.
    const resB = await postRaw(port, `/mcp/${leaseB.token}`, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "chat", arguments: {} },
    });
    assert.equal(resB.json.result.content[0].text, "bot-b-ok");

    // Aborting Bot A's turn immediately cancels its in-flight MCP tool call.
    turnAbort.abort();
    const resA = await pendingA;
    assert.equal(abortedTool, true);
    assert.equal(resA.json.result.isError, true);
    assert.match(resA.json.result.content[0].text, /aborted/);
  } finally {
    releaseTool?.();
    await bridge.close();
  }
});
