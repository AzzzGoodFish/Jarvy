import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { paginateList } from "../.test-dist/server/service/bot/tools/list-query.js";
import { Workspace } from "../.test-dist/server/service/bot/workspace.js";
import { fileTools } from "../.test-dist/server/infra/tools/files.js";
import { JarvyMcpBridge } from "../.test-dist/server/infra/cli/mcp-bridge.js";
import { botPromptParts } from "../.test-dist/server/service/bot/prompt.js";
import { Tools } from "../.test-dist/server/service/bot/tools.js";
import { chatTools } from "../.test-dist/server/service/bot/tools/chats.js";
import { taskTools } from "../.test-dist/server/service/bot/tools/tasks.js";

test("paginateList enforces offset, limit, and item-boundary UTF-8 byte budget", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ id: i, text: "x".repeat(120) }));
  const page1 = paginateList(items, { defaultLimit: 10, maxBytes: 400 });
  assert.equal(page1.total, 10);
  assert.ok(page1.items.length >= 1 && page1.items.length < 10);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextOffset, page1.items.length);

  const page2 = paginateList(items, { offset: page1.nextOffset, limit: 3, defaultLimit: 10 });
  assert.equal(page2.items.length, 3);
  assert.equal(page2.items[0].id, page1.nextOffset);

  // Oversized single item is still returned so pagination never stalls
  const huge = [{ id: 0, text: "y".repeat(2000) }];
  const single = paginateList(huge, { defaultLimit: 10, maxBytes: 200 });
  assert.equal(single.items.length, 1);
  assert.equal(single.hasMore, false);
});

test("chats.list and tasks.list default to active/open items with counts, filters, and to_file export", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvy-tools-list-"));
  try {
    const written = [];
    const workspace = {
      async writeTempFile(name, content) {
        written.push({ name, content });
        return `temp/${name}`;
      },
    };
    const chatsListTool = chatTools.find(t => t.name === "chats.list");
    const tasksListTool = taskTools.find(t => t.name === "tasks.list");

    const now = Date.now();
    const fakeChats = {
      channels: { sections: () => [] },
      member: () => ({ id: "u1", name: "fish" }),
      list: () => [
        { id: "dm-1", type: "dm", title: "fish", memberIds: ["bot-1", "u1"], unread: 0, mentions: 0, subscribed: false, updatedAt: now },
        { id: "ch-1", type: "channel", title: "Dev", memberIds: ["bot-1", "u1"], unread: 2, mentions: 0, subscribed: true, updatedAt: now },
      ],
      threads: {
        followedChats: () => [
          { id: "th-open", type: "thread", title: "Active PR", parentId: "ch-1", status: "open", memberIds: ["bot-1"], unread: 1, mentions: 0, subscribed: false, updatedAt: now },
          ...Array.from({ length: 12 }, (_, i) => ({
            id: `th-done-${i}`, type: "thread", title: `Old thread ${i}`, parentId: "ch-1", status: "done",
            memberIds: ["bot-1"], unread: 0, mentions: 0, subscribed: false, updatedAt: now - i * 1000,
          })),
        ],
      },
    };
    const fakeTasks = [
      { id: "t-active", name: "Daily standup", schedule: { kind: "daily", hour: 9, minute: 0 }, state: "active", nextRunAt: now + 60_000, lastRunAt: null, instruction: "go" },
      { id: "t-paused", name: "Weekly report", schedule: { kind: "weekly", weekday: 1, hour: 10, minute: 0 }, state: "paused", nextRunAt: null, lastRunAt: null, instruction: "go" },
      ...Array.from({ length: 15 }, (_, i) => ({
        id: `t-done-${i}`, name: `One-off ${i}`, schedule: { kind: "once", at: new Date(now).toISOString() }, state: "done", nextRunAt: null, lastRunAt: now, instruction: "go",
      })),
    ];

    const ctx = {
      bot: "bot-1",
      chats: fakeChats,
      scope: { workspace, tasks: { list: () => fakeTasks } },
    };

    // chats.list defaults to omitting done threads
    const defaultChats = await chatsListTool.run({}, ctx, { toolCallId: "1" });
    assert.equal(defaultChats.chats.length, 3);
    assert.equal(defaultChats.hiddenDoneThreads, 12);

    // chats.list status=done & query
    const doneChats = await chatsListTool.run({ type: "thread", status: "done", query: "Old thread 1" }, ctx, { toolCallId: "2" });
    assert.ok(doneChats.chats.every(c => c.status === "done"));
    assert.ok(doneChats.chats.some(c => c.id === "th-done-1"));

    // chats.list to_file=true
    const exportedChats = await chatsListTool.run({ status: "all", to_file: true }, ctx, { toolCallId: "3" });
    assert.match(exportedChats.path, /^temp\/chats-.*\.json$/);
    assert.equal(exportedChats.count, 15);
    assert.equal(written.length, 1);

    // tasks.list defaults to open (active + paused) and reports doneCount
    const defaultTasks = await tasksListTool.run({}, ctx, { toolCallId: "4" });
    assert.equal(defaultTasks.tasks.length, 2);
    assert.equal(defaultTasks.doneCount, 15);

    const allTasks = await tasksListTool.run({ state: "all", limit: 5, offset: 0 }, ctx, { toolCallId: "5" });
    assert.equal(allTasks.tasks.length, 5);
    assert.equal(allTasks.total, 17);
    assert.equal(allTasks.hasMore, true);
    assert.equal(allTasks.nextOffset, 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cold-start temp/ spill writes and reads without booting stopped remote sandbox, and falls back when warm", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvy-temp-fastpath-"));
  try {
    let sandboxRunning = false;
    let envCalls = 0;
    const remoteFiles = new Map();
    const remoteEnv = {
      id: "vm-1",
      kind: "computer",
      local: false,
      cwd: "/workspace",
      async exists(p) { envCalls++; return remoteFiles.has(p); },
      async head(p, n) { envCalls++; return (remoteFiles.get(p) ?? Buffer.alloc(0)).subarray(0, n); },
      async readFile(p) {
        envCalls++;
        if (!remoteFiles.has(p)) throw new Error("ENOENT: " + p);
        return remoteFiles.get(p);
      },
      async fileSize(p) { envCalls++; return remoteFiles.has(p) ? remoteFiles.get(p).length : null; },
      async writeFile(p, c) { envCalls++; remoteFiles.set(p, Buffer.from(c)); },
      async appendFile() { envCalls++; },
      async mkdir() { envCalls++; },
      async exec() { envCalls++; return { stdout: "", stderr: "", exitCode: 0 }; },
      async close() {},
    };

    const workspace = new Workspace(
      dir,
      () => remoteEnv,
      () => ({ kind: "computer", cwd: "/workspace" }),
      { isOwnSandbox: () => true, isOwnSandboxRunning: () => sandboxRunning },
    );

    // 1. Sandbox stopped: writeTempFile writes to control-plane workspace/temp without touching remoteEnv
    const relPath = await workspace.writeTempFile("spill-1.json", '{"hello":"world"}\nline2\n');
    assert.equal(relPath, "temp/spill-1.json");
    assert.equal(envCalls, 0);
    assert.equal(await readFile(join(dir, "temp", "spill-1.json"), "utf8"), '{"hello":"world"}\nline2\n');

    // 2. Sandbox stopped: read("temp/spill-1.json") serves from local temp fast-path with ZERO remoteEnv calls
    const [readTool] = fileTools(
      () => ({ env: remoteEnv, name: "Sandbox", toolCallId: "t1" }),
      { maxInlineBytes: 4096, localTempDir: join(dir, "temp"), isOwnSandboxRunning: () => sandboxRunning },
    );
    const resCold = await readTool.execute({ path: "temp/spill-1.json" }, { toolCallId: "t1", cwd: "/workspace" });
    assert.match(resCold.text, /"hello":"world"/);
    assert.equal(envCalls, 0);

    // 3. Sandbox becomes warm later: syncColdTempTo copies cold-written temp/ files into the VM and cleans local copy
    sandboxRunning = true;
    await workspace.syncColdTempTo(remoteEnv);
    assert.ok(remoteFiles.has("/workspace/temp/spill-1.json"));
    assert.equal(existsSync(join(dir, "temp", "spill-1.json")), false);
    const resWarmSynced = await readTool.execute({ path: "/workspace/temp/spill-1.json" }, { toolCallId: "t2", cwd: "/workspace" });
    assert.match(resWarmSynced.text, /"hello":"world"/);
    assert.ok(envCalls >= 1);

    // 4. Path traversal outside temp/ is never served by local fallback
    await assert.rejects(() => readTool.execute({ path: "temp/../secret.txt" }, { toolCallId: "t3", cwd: "/workspace" }), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("JarvyMcpBridge spills oversized masked outputs to Bot temp/ with inline preview and read hint", async () => {
  const bridge = new JarvyMcpBridge("0.24.2-test");
  const spilled = [];
  const hugePayload = Array.from({ length: 120 }, (_, i) => `row-${i}: secret=TOPSECRET_12345 payload=${"a".repeat(80)}`).join("\n");

  const lease = await bridge.register({
    botId: "bot-spill",
    tools: [{
      name: "chat",
      description: "Chat gateway",
      parameters: { type: "object", properties: {} },
      execute: async () => hugePayload,
    }],
    workspaceTools: [{
      name: "read",
      description: "Read file",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ text: `${"x".repeat(4200)}\n\n[50 more lines in file. Use offset=201 to continue.]` }),
    }],
    secrets: {
      masker: () => ({
        empty: false,
        mask: text => text.replaceAll("TOPSECRET_12345", "[REDACTED]"),
        maskDeep: value => value,
      }),
    },
    maxInlineBytes: 4096,
    spillOutput: async (toolName, content) => {
      spilled.push({ toolName, content });
      return "temp/tool-chat-1.txt";
    },
  });

  try {
    lease.beginTurn();
    const res = await fetch(lease.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat", arguments: {} } }),
    });
    const body = await res.json();
    const text = body.result.content[0].text;
    assert.ok(Buffer.byteLength(text, "utf8") < 4500);
    assert.match(text, /Full output saved to temp\/tool-chat-1\.txt/);
    assert.match(text, /use read\(path="temp\/tool-chat-1\.txt"/);
    assert.doesNotMatch(text, /TOPSECRET_12345/);
    assert.equal(spilled.length, 1);
    assert.doesNotMatch(spilled[0].content, /TOPSECRET_12345/);
    assert.match(spilled[0].content, /\[REDACTED\]/);

    // `read` already owns its own byte/line pagination and must NEVER be double-spilled by JarvyMcpBridge.
    const readRes = await fetch(lease.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read", arguments: {} } }),
    });
    const readBody = await readRes.json();
    const readText = readBody.result.content[0].text;
    assert.match(readText, /\[50 more lines in file\. Use offset=201 to continue\.\]/);
    assert.doesNotMatch(readText, /Output truncated:/);
    assert.equal(spilled.length, 1);
  } finally {
    lease.revoke();
    await bridge.close();
  }
});

test("botPromptParts omits codemode and context.handoff for CLI backends and keeps them for Pi", () => {
  const setup = {
    identity: () => ({ name: "Jarvy", description: "Helper", persona: "", agent: false }),
    home: () => ({ kind: "computer", cwd: "/workspace" }),
  };
  const piText = botPromptParts(setup, [], { codemode: true, handoff: true }).map(p => p.text).join("\n");
  const cliText = botPromptParts(setup, [], { codemode: false, handoff: false }).map(p => p.text).join("\n");
  assert.match(piText, /codemode/);
  assert.match(piText, /context\.handoff/);
  assert.doesNotMatch(cliText, /codemode/);
  assert.doesNotMatch(cliText, /context\.handoff/);
  assert.match(cliText, /to_file=true/);
});

test("Tools gateway hides context.handoff from list, describe, and call when unavailable", async () => {
  const makeGateway = handoffAvailable => new Tools({
    agent: false,
    handoff: { available: () => handoffAvailable, request: () => {} },
  }).definitions()[0];
  const ctx = { toolCallId: "t1" };

  const cliGateway = makeGateway(false);
  const cliList = await cliGateway.execute({ action: "list" }, ctx);
  assert.equal(cliList.some(entry => entry.name === "context.handoff"), false);
  await assert.rejects(() => cliGateway.execute({ action: "describe", tool: "context.handoff" }, ctx), /Unknown chat tool/);
  await assert.rejects(() => cliGateway.execute({ action: "call", tool: "context.handoff", args: { summary: "x" } }, ctx), /Unknown chat tool/);

  const piGateway = makeGateway(true);
  const piList = await piGateway.execute({ action: "list" }, ctx);
  assert.equal(piList.some(entry => entry.name === "context.handoff"), true);
  const piDesc = await piGateway.execute({ action: "describe", tool: "context.handoff" }, ctx);
  assert.equal(piDesc.name, "context.handoff");
});
