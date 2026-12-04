import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

import {
  AgyDriver,
  buildAgyAgentMarkdown,
  buildAgyLockdownSettings,
  buildAgyMcpConfig,
  parseAgyModels,
  parseAgyOutputLine,
  parseAgyUsage,
  summarizeCliError,
} from "../.test-dist/server/infra/cli/agy-driver.js";
import { JarvyMcpBridge } from "../.test-dist/server/infra/cli/mcp-bridge.js";
import { CliSession } from "../.test-dist/server/infra/cli/session.js";
import {
  CLI_SESSION_SCHEMA_VERSION,
  prepareSpillFile,
  readPersistedCliSession,
  resolveEffectiveCliModel,
  writePersistedCliSession,
} from "../.test-dist/server/infra/cli/session-helpers.js";
import { Store } from "../.test-dist/server/infra/storage/store.js";
import { backendKindForConnection } from "../.test-dist/server/shared/cli-providers.js";

test("AgyDriver parsers: models folding & thinkingLevelMap, /usage TSV, stream-json events, agent markdown & lockdown", () => {
  const models = parseAgyModels([
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-carbon-high\tGemini 4 Carbon (High)",
    "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
    "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
    "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
    "gemini-4-neon-high\tDuplicate Ignored",
    "",
  ].join("\n"));
  assert.equal(models.length, 4);
  assert.equal(models[0].id, "gemini-4-neon");
  assert.equal(models[0].name, "Gemini 4 Neon");
  assert.equal(models[0].api, "cli-antigravity");
  assert.equal(models[0].reasoning, true);
  assert.equal(models[0].contextWindow, 1_000_000);
  assert.equal(models[0].cost, null);
  assert.deepEqual(models[0].thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "gemini-4-neon-low",
    medium: "gemini-4-neon-medium",
    high: "gemini-4-neon-high",
    xhigh: "gemini-4-neon-xhigh",
    max: null,
  });
  assert.equal(models[1].id, "gemini-4-carbon");
  assert.equal(models[1].thinkingLevelMap.xhigh, null);
  assert.equal(models[2].id, "gemini-pro-orchestrator-neon");
  assert.equal(models[2].reasoning, false);
  assert.deepEqual(models[2].thinkingLevelMap, {});
  assert.equal(models[3].id, "claude-sonnet-5-5");
  assert.equal(models[3].contextWindow, 200_000);
  assert.equal(models[3].thinkingLevelMap.high, "claude-sonnet-5-5-high");

  // Effective CLI model resolution & nearest-level clamping + legacy raw-slug passthrough.
  assert.deepEqual(resolveEffectiveCliModel(models[0], "auto"), { modelId: "gemini-4-neon-medium", thinkingLevel: "medium" });
  assert.deepEqual(resolveEffectiveCliModel(models[0], "xhigh"), { modelId: "gemini-4-neon-xhigh", thinkingLevel: "xhigh" });
  assert.deepEqual(resolveEffectiveCliModel(models[0], "off"), { modelId: "gemini-4-neon-low", thinkingLevel: "low" });
  assert.deepEqual(resolveEffectiveCliModel(models[1], "medium"), { modelId: "gemini-4-carbon-low", thinkingLevel: "low" });
  assert.deepEqual(resolveEffectiveCliModel({ id: "gemini-4-neon-high", reasoning: true, thinkingLevelMap: {} }, "auto"), {
    modelId: "gemini-4-neon-high", thinkingLevel: "auto",
  });

  const usage = parseAgyUsage([
    "Gemini Models\tFive Hour Limit Remaining\t94%\t2026-12-03T12:00:00Z",
    "Gemini Models\tWeekly Limit Remaining\t64%\t2026-12-10T00:00:00Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t80%\t2026-12-03T12:00:00Z",
  ].join("\n"));
  assert.equal(usage.windows.length, 3);
  assert.equal(usage.windows[0].kind, "hours");
  assert.equal(usage.windows[0].hours, 5);
  assert.equal(usage.windows[0].remaining, 0.94);
  assert.equal(usage.windows[1].kind, "week");
  assert.equal(usage.windows[1].remaining, 0.64);

  assert.deepEqual(
    parseAgyOutputLine(JSON.stringify({ event: "init", conversation_id: "conv-42", init: { model: "gemini-4-carbon-high" } })),
    [{ type: "init", conversationId: "conv-42", model: "gemini-4-carbon-high" }],
  );
  assert.deepEqual(
    parseAgyOutputLine(JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1, step_type: "agent_response",
        text_delta: "Hello ", usage: { input_tokens: 4200, output_tokens: 15, cache_read_tokens: 1000, total_tokens: 4215 },
      },
    })),
    [
      { type: "text_delta", stepIndex: 1, delta: "Hello " },
      { type: "usage", stepIndex: 1, usage: { inputTokens: 4200, outputTokens: 15, cacheReadTokens: 1000, totalTokens: 4215 } },
    ],
  );
  assert.deepEqual(
    parseAgyOutputLine(JSON.stringify({ event: "result", conversation_id: "conv-42", result: { status: "SUCCESS", response: "Hello world" } })),
    [{ type: "result", conversationId: "conv-42", status: "completed", response: "Hello world" }],
  );
  assert.deepEqual(parseAgyOutputLine("non-json log line"), []);

  const md = buildAgyAgentMarkdown("http://127.0.0.1:9999/mcp/tok", "You are Jarvy Bot.");
  assert.match(md, /tools: \[\]/);
  assert.match(md, /mainAgent: true/);
  assert.match(md, /subagent: false/);
  assert.doesNotMatch(md, /mcpServers:/);
  assert.match(md, /You are Jarvy Bot\./);

  const mcpCfg = JSON.parse(buildAgyMcpConfig("http://127.0.0.1:9999/mcp/tok", ["chat", "read", "bash"]));
  assert.equal(mcpCfg.mcpServers.jarvy.serverUrl, "http://127.0.0.1:9999/mcp/tok");
  assert.equal(mcpCfg.mcpServers.jarvy.timeoutSeconds, 600);
  assert.deepEqual(mcpCfg.mcpServers.jarvy.tools, {
    chat: { eager: true },
    read: { eager: true },
    bash: { eager: true },
  });

  const settings = JSON.parse(buildAgyLockdownSettings());
  assert.equal(settings.disableSlashCommands, true);
  assert.equal(settings.allowNonWorkspaceAccess, false);
  assert.ok(settings.permissions.deny.includes("command(*)"));
  assert.ok(settings.permissions.deny.includes("read_file(*)"));
  assert.ok(settings.permissions.deny.includes("list_resources"));
  assert.ok(settings.permissions.deny.includes("read_resource"));
  assert.ok(settings.permissions.deny.includes("manage_task"));
  assert.deepEqual(settings.permissions.allow, ["mcp(jarvy/*)"]);

  assert.equal(
    summarizeCliError("E1203 stack line 1\nWraps: (2) ...\nFailed to start: $HOME is not defined\n"),
    "Failed to start: $HOME is not defined",
  );
});

test("SQLite v39 migration & ModelConnectionRepository accept authType=cli connections", () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvy-cli-store-"));
  try {
    const store = new Store(dir);
    try {
      const conn = store.connections.create({
        providerName: "antigravity-cli",
        displayName: "Antigravity CLI",
        kind: "builtin",
        authType: "cli",
      });
      assert.equal(conn.authType, "cli");
      assert.equal(conn.api, "cli-antigravity");
      assert.equal(conn.configured, true);
      assert.equal(backendKindForConnection(conn), "cli:agy");

      const updated = store.connections.saveModel(conn.id, {
        id: "gemini-4-hydrogen-low",
        name: "Gemini 4 Hydrogen (Low)",
        api: "cli-antigravity",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 1_000_000,
        maxTokens: 65_536,
      });
      assert.equal(updated.models.length, 1);
      assert.throws(() => store.connections.saveCredential(conn.id, { apiKey: "nope" }), /CLI providers/);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Writes a tiny executable Node mock `agy` CLI that speaks exact stream-json + calls the configured MCP URL. */
function writeMockAgyScript(dir) {
  const scriptPath = join(dir, "mock-agy.mjs");
  const spawnLogPath = join(dir, "spawns.jsonl");
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model");
const convIdx = args.indexOf("--conversation");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "unknown";
const resumedConv = convIdx >= 0 ? args[convIdx + 1] : null;
const convId = resumedConv || "conv-mock-001";

const mcpConfig = JSON.parse(readFileSync(join(process.cwd(), ".agents", "mcp_config.json"), "utf8"));
const mcpUrl = mcpConfig?.mcpServers?.jarvy?.serverUrl || "";

appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify({
  pid: process.pid,
  model,
  resumedConv,
  gogc: process.env.GOGC,
  gomemlimit: process.env.GOMEMLIMIT,
  cwd: process.cwd(),
}) + "\\n");

async function callMcp(id, method, params) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return res.json();
}

process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId, init: { model } }) + "\\n");

const rl = createInterface({ input: process.stdin });
rl.on("line", async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const text = msg?.message?.content ?? "";
  if (text.includes("CALL_TOOLS")) {
    await callMcp(1, "initialize", { protocolVersion: "2025-11-25" });
    const r = await callMcp(2, "tools/call", { name: "read", arguments: { path: "secret.txt" } });
    const content = r?.result?.content?.[0]?.text ?? "";
    process.stdout.write(JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1, step_type: "agent_response",
        text_delta: "READ=" + content,
        usage: { input_tokens: 3900, output_tokens: 24, cache_read_tokens: 1200, total_tokens: 3924 },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      event: "result", conversation_id: convId,
      result: {
        status: "SUCCESS",
        response: "READ=" + content,
        usage: { input_tokens: 7000, output_tokens: 50, cache_read_tokens: 2400, total_tokens: 7050 },
      },
    }) + "\\n");
  } else if (text.includes("WAIT_ABORT")) {
    // Call hanging MCP tool and wait for SIGINT/abort.
    callMcp(3, "tools/call", { name: "chat", arguments: { action: "hang" } }).catch(() => {});
  } else if (text.includes("NO_STEP_USAGE")) {
    // Emulates an empty/cached turn where agy emits no step_update.usage and only echoes conversation-cumulative result.usage.
    process.stdout.write(JSON.stringify({
      event: "result", conversation_id: convId,
      result: {
        status: "SUCCESS",
        response: "",
        usage: { input_tokens: 187912, output_tokens: 12564, cache_read_tokens: 950031, total_tokens: 200476 },
      },
    }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1, step_type: "agent_response",
        text_delta: "ECHO:" + model + ":" + convId,
        usage: { input_tokens: 4100, output_tokens: 12, total_tokens: 4112 },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      event: "result", conversation_id: convId,
      result: {
        status: "SUCCESS",
        response: "ECHO:" + model + ":" + convId,
        usage: { input_tokens: 4100, output_tokens: 12, total_tokens: 4112 },
      },
    }) + "\\n");
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return { scriptPath, spawnLogPath };
}

test("CliSession E2E: lazy spawn, MCP tool calls, warm reuse, idle eviction, --conversation resume & abort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvy-cli-e2e-"));
  const prevBin = process.env.JARVY_AGY_BIN;
  const bridge = new JarvyMcpBridge("0.23.1");

  try {
    const { scriptPath, spawnLogPath } = writeMockAgyScript(dir);
    process.env.JARVY_AGY_BIN = scriptPath;

    const store = new Store(join(dir, "data"));
    const conn = store.connections.create({
      providerName: "antigravity-cli",
      displayName: "Antigravity CLI",
      kind: "builtin",
      authType: "cli",
    });
    store.connections.saveModel(conn.id, {
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      api: "cli-antigravity",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_000_000,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "gemini-4-hydrogen-low",
        medium: "gemini-4-hydrogen-medium",
        high: "gemini-4-hydrogen-high",
        xhigh: "gemini-4-hydrogen-xhigh",
        max: null,
      },
    });
    store.connections.saveModel(conn.id, {
      id: "gemini-4-carbon-high",
      name: "Gemini 4 Carbon (High)",
      api: "cli-antigravity",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_000_000,
    });
    const bot = store.bots.create("CLI Bot");

    const files = new Map([[posix.resolve("/ws", "secret.txt"), Buffer.from("token=SECRET_XYZ")]]);
    const env = {
      id: "env-1", kind: "computer", local: false, cwd: "/ws",
      async exec() { return { exitCode: 0 }; },
      async readFile(p) { return files.get(p); },
      async head(p, n) { return files.get(p).subarray(0, n); },
      async readRange(p, off, len) { return files.get(p).subarray(off, off + len); },
      async writeFile(p, c) { files.set(p, Buffer.from(c)); },
      async appendFile() {},
      async mkdir() {},
      async exists(p) { return files.has(p); },
      async fileSize(p) { return files.get(p)?.length ?? null; },
      async close() {},
    };
    const jobs = {
      start: () => "j1", wait: async () => ({}), list: () => [], read: async () => ({}), stop: async () => ({}),
    };
    const secrets = {
      resolve: () => ({ values: {} }),
      record: () => {},
      masker: () => ({
        empty: false,
        mask: s => s.replaceAll("SECRET_XYZ", "[REDACTED]"),
        maskDeep: v => typeof v === "string" ? v.replaceAll("SECRET_XYZ", "[REDACTED]") : v,
      }),
    };

    let toolAborted = false;
    let notifyHangStarted = () => {};
    const hangStarted = new Promise(resolve => { notifyHangStarted = resolve; });
    const chatTool = {
      name: "chat",
      description: "Chat gateway",
      parameters: { type: "object", properties: { action: { type: "string" } } },
      execute(args, { signal }) {
        if (args.action === "hang") {
          notifyHangStarted();
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              toolAborted = true;
              reject(new Error("aborted"));
            }, { once: true });
          });
        }
        return Promise.resolve({ ok: true });
      },
    };

    const history = [];
    const liveEvents = [];
    const session = await CliSession.create({
      store,
      bot,
      selection: { connectionId: conn.id, modelId: "gemini-4-hydrogen", thinkingLevel: "low" },
      driver: new AgyDriver(),
      bridge,
      tools: [chatTool],
      systemPrompt: () => [{ name: "identity", text: "You are CLI Bot." }],
      onHistory: draft => { history.push(draft); },
      activity: () => {},
      live: event => liveEvents.push(event),
      environment: () => env,
      environmentName: () => "your sandbox",
      jobs,
      secrets,
      idleEvictMs: 120,
    });

    try {
      // 1. Lazy spawn: NO subprocess spawned on create().
      assert.equal(existsSync(spawnLogPath), false);
      assert.equal(session.capabilities.backendKind, "cli:agy");
      assert.equal(session.capabilities.nativeCompaction, true);
      assert.equal(session.capabilities.supportsSteer, false);

      // 2. Turn 1: spawns mock agy, calls MCP read tool, masks secret, records history & context (from step_update, ignoring cumulative result.usage).
      const res1 = await session.prompt("<batch>CALL_TOOLS</batch>");
      assert.equal(res1.outcome, "completed");
      assert.equal(session.sessionId, "conv-mock-001");
      assert.equal(session.context?.tokens, 5124);
      assert.equal(session.context?.contextWindow, 1_000_000);
      assert.equal(history[1].usage.total_tokens, 5124);

      // 2b. A turn with no step_update.usage must NOT spike context.tokens to agy's conversation-cumulative result.usage (e.g. 1,150,507).
      const resEmpty = await session.prompt("<batch>NO_STEP_USAGE</batch>");
      assert.equal(resEmpty.outcome, "completed");
      assert.equal(session.context?.tokens, 5124);
      assert.equal(history[3].usage, null);
      assert.ok(liveEvents.some(e => e.type === "tool_start" && e.name === "read"));
      assert.ok(liveEvents.some(e => e.type === "block_delta" && e.delta.includes("token=[REDACTED]")));
      assert.ok(!liveEvents.some(e => e.type === "block_delta" && e.delta.includes("SECRET_XYZ")));
      assert.equal(history.length, 4);
      assert.equal(history[1].role, "assistant");
      assert.equal(history[1].model.id, "gemini-4-hydrogen");

      // Isolated agent workspace is under bot's agent/cli-antigravity-cli/, NOT bot's workspace/.
      assert.equal(existsSync(join(bot.workspacePath, ".agents")), false);

      // 3. Turn 2 immediately while warm -> reuses same subprocess PID (spawned with mapped slug gemini-4-hydrogen-low)!
      const res2 = await session.prompt("<batch>SECOND_TURN</batch>");
      assert.equal(res2.outcome, "completed");
      const spawnsAfter2 = readFileSync(spawnLogPath, "utf8").trim().split("\n").map(l => JSON.parse(l));
      assert.equal(spawnsAfter2.length, 1);
      assert.equal(spawnsAfter2[0].model, "gemini-4-hydrogen-low");
      assert.equal(spawnsAfter2[0].gogc, "20");
      assert.equal(spawnsAfter2[0].gomemlimit, "96MiB");

      // 4. Wait past idleEvictMs -> subprocess evicted (0 MB RAM); Turn 3 respawns with --conversation conv-mock-001!
      await new Promise(r => setTimeout(r, 260));
      const res3 = await session.prompt("<batch>AFTER_EVICT</batch>");
      assert.equal(res3.outcome, "completed");
      const spawnsAfter3 = readFileSync(spawnLogPath, "utf8").trim().split("\n").map(l => JSON.parse(l));
      assert.equal(spawnsAfter3.length, 2);
      assert.equal(spawnsAfter3[1].resumedConv, "conv-mock-001");

      // 5. Thinking-level switch on the SAME folded model recycles subprocess with mapped --model slug & resumes conversation.
      const resolvedLevel = await session.configure({ connectionId: conn.id, modelId: "gemini-4-hydrogen", thinkingLevel: "xhigh" });
      assert.equal(resolvedLevel, "xhigh");
      const res4 = await session.prompt("<batch>NEW_THINKING</batch>");
      assert.equal(res4.outcome, "completed");
      const spawnsAfter4 = readFileSync(spawnLogPath, "utf8").trim().split("\n").map(l => JSON.parse(l));
      assert.equal(spawnsAfter4.length, 3);
      assert.equal(spawnsAfter4[2].model, "gemini-4-hydrogen-xhigh");
      assert.equal(spawnsAfter4[2].resumedConv, "conv-mock-001");

      // 6. Mid-turn abort cancels in-flight MCP tool call and resolves interrupted.
      const abortTurn = session.prompt("<batch>WAIT_ABORT</batch>");
      await hangStarted;
      session.requestAbort();
      const res5 = await abortTurn;
      assert.equal(res5.outcome, "interrupted");
      assert.equal(toolAborted, true);
    } finally {
      await session.dispose();
      store.close();
    }
  } finally {
    if (prevBin === undefined) delete process.env.JARVY_AGY_BIN;
    else process.env.JARVY_AGY_BIN = prevBin;
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readPersistedCliSession ignores pre-v2 legacy sessions and round-trips v2 sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jarvy-cli-sess-schema-"));
  try {
    const file = join(dir, "session.json");
    // Legacy v0.24.0 / v0.24.1 session.json without schemaVersion must NOT be resumed.
    writeFileSync(file, JSON.stringify({ conversationId: "legacy-conv-1", modelId: "gemini-4-neon-high", updatedAt: 1000 }));
    assert.equal(await readPersistedCliSession(file), null);

    // Explicit older schemaVersion is also rejected.
    writeFileSync(file, JSON.stringify({ conversationId: "legacy-conv-2", modelId: "gemini-4-neon-high", updatedAt: 1000, schemaVersion: 1 }));
    assert.equal(await readPersistedCliSession(file), null);

    // writePersistedCliSession stamps CLI_SESSION_SCHEMA_VERSION and round-trips cleanly.
    await writePersistedCliSession(file, { conversationId: "v2-conv-1", modelId: "gemini-4-neon-high", updatedAt: 2000 });
    const loaded = await readPersistedCliSession(file);
    assert.deepEqual(loaded, {
      conversationId: "v2-conv-1",
      modelId: "gemini-4-neon-high",
      updatedAt: 2000,
      schemaVersion: CLI_SESSION_SCHEMA_VERSION,
    });

    // prepareSpillFile pretty-prints valid JSON into multi-line .json and keeps plain/broken text as .txt.
    const pretty = prepareSpillFile("chat", '{"a":1,"items":[{"id":"m1"},{"id":"m2"}]}', 3, "abc123");
    assert.equal(pretty.filename, "tool-chat-3-abc123.json");
    assert.ok(pretty.body.includes("\n  \"items\": [\n"));
    assert.deepEqual(JSON.parse(pretty.body), { a: 1, items: [{ id: "m1" }, { id: "m2" }] });

    const broken = prepareSpillFile("bash", "{not valid json", 4, "def456");
    assert.equal(broken.filename, "tool-bash-4-def456.txt");
    assert.equal(broken.body, "{not valid json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
