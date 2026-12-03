import test from "node:test";
import assert from "node:assert/strict";
import { posix } from "node:path";

import { EnvironmentAnnouncer, workspaceTools } from "../.test-dist/server/infra/tools/workspace.js";
import { AgentRuntime } from "../.test-dist/server/service/bot/agent-runtime.js";
import { PromptLog } from "../.test-dist/server/shared/prompt-change.js";

/** In-memory WorkEnvironment for testing the decoupled workspace tools without Pi or Docker. */
function createMemoryEnv(id, cwd, initialFiles = {}) {
  const files = new Map();
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(posix.resolve(cwd, k), Buffer.isBuffer(v) ? v : Buffer.from(v, "utf-8"));
  }
  const createdDirs = [];
  const env = {
    id,
    kind: "computer",
    local: false,
    cwd,
    async exec() { return { exitCode: 0 }; },
    async readFile(path) {
      const buf = files.get(path);
      if (!buf) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return buf;
    },
    async head(path, bytes) {
      const buf = await env.readFile(path);
      return buf.subarray(0, bytes);
    },
    async readRange(path, offset, length) {
      const buf = await env.readFile(path);
      return buf.subarray(offset, offset + length);
    },
    async writeFile(path, content) {
      files.set(path, Buffer.isBuffer(content) ? content : Buffer.from(content, "utf-8"));
    },
    async appendFile(path, content) {
      const prev = files.get(path) ?? Buffer.alloc(0);
      files.set(path, Buffer.concat([prev, Buffer.from(content)]));
    },
    async mkdir(path) { createdDirs.push(path); },
    async exists(path) { return files.has(path); },
    async fileSize(path) { return files.get(path)?.length ?? null; },
    async close() {},
    _files: files,
    _dirs: createdDirs,
  };
  return env;
}

function createFakeJobs() {
  const started = [];
  let seq = 0;
  const jobs = {
    start(spec) {
      const id = `job-${++seq}`;
      started.push({ id, spec });
      return id;
    },
    async wait(id, opts) {
      const entry = started.find(item => item.id === id);
      const out = `ran:${entry.spec.execCommand}`;
      opts.onProgress?.({
        id, status: "done", output: out, outputLines: 1, outputBytes: out.length, totalLines: 1,
        truncated: false, truncatedBy: null, lastLinePartial: false, structuredOutput: out, structuredTruncated: false,
      });
      return {
        state: "done", id, status: "done", exitCode: 0, durationMs: 120,
        output: out, outputLines: 1, outputBytes: out.length, totalLines: 1,
        truncated: false, truncatedBy: null, lastLinePartial: false, structuredOutput: out, structuredTruncated: false,
      };
    },
    list() {
      return started.map(item => ({
        id: item.id, status: "done", command: item.spec.displayCommand, env: item.spec.envName,
        exitCode: 0, durationMs: 120, totalLines: 1,
      }));
    },
    async read(id) {
      return {
        id, status: "done", env: "sandbox", exitCode: 0, durationMs: 120,
        fromLine: 1, toLine: 1, totalLines: 1, droppedLines: 0, hasMore: false, output: "line1",
      };
    },
    async stop(id) {
      return {
        id, status: "stopped", alreadyFinished: false, exitCode: null, durationMs: 50, totalLines: 0, output: "",
      };
    },
    _started: started,
  };
  return jobs;
}

function createFakeSecrets(values) {
  const recorded = [];
  const entries = Object.entries(values);
  const maskString = text => entries.reduce((acc, [, v]) => acc.split(v).join("[REDACTED]"), text);
  const maskDeep = val => {
    if (typeof val === "string") return maskString(val);
    if (Array.isArray(val)) return val.map(maskDeep);
    if (val && typeof val === "object") {
      return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, maskDeep(v)]));
    }
    return val;
  };
  return {
    resolve(names) {
      const refused = names.filter(name => !(name in values));
      if (refused.length) return { refused };
      return { values: Object.fromEntries(names.map(name => [name, values[name]])) };
    },
    record(names, ctx) { recorded.push({ names, ctx }); },
    masker: () => ({ empty: entries.length === 0, mask: maskString, maskDeep }),
    _recorded: recorded,
  };
}

test("decoupled workspace tools: read, write, edit, bash, bash_job, secrets, and announcer", async () => {
  const pngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  ]);
  const envA = createMemoryEnv("env-a", "/workspace", {
    "hello.txt": "\uFEFFline1\r\nline2\r\nline3\r\nsecret=SUPER_SECRET_42\r\n",
    "pic.png": pngHeader,
  });
  const envB = createMemoryEnv("env-b", "/remote/app", { "app.txt": "alpha\nbeta\ngamma" });
  let active = { env: envA, name: "your sandbox" };
  const jobs = createFakeJobs();
  const secrets = createFakeSecrets({ API_TOKEN: "SUPER_SECRET_42" });
  const announcer = new EnvironmentAnnouncer();

  const tools = new Map(workspaceTools(() => active, jobs, secrets, announcer).map(t => [t.name, t]));
  assert.deepEqual([...tools.keys()].sort(), ["bash", "bash_job", "edit", "read", "write"]);

  // 1. First read announces envA and masks secret value in both text and structuredContent.
  const r1 = await tools.get("read").execute({ path: "hello.txt", offset: 1, limit: 4 }, { toolCallId: "tc-1" });
  assert.match(r1.text, /^\[env: your sandbox \(\/workspace\)\]\n/);
  assert.ok(r1.text.includes("secret=[REDACTED]"));
  assert.ok(!r1.text.includes("SUPER_SECRET_42"));
  assert.ok(!String(r1.structuredContent).includes("SUPER_SECRET_42"));
  assert.match(r1.text, /1 more lines in file\. Use offset=5 to continue\./);

  // 2. Second call in same env does NOT repeat [env: ...]. Image sniffing returns image attachment.
  const img = await tools.get("read").execute({ path: "pic.png" }, { toolCallId: "tc-2" });
  assert.equal(img.text, "Read image file [image/png]");
  assert.equal(img.images?.length, 1);
  assert.equal(img.images[0].mimeType, "image/png");
  assert.equal(img.images[0].data, pngHeader.toString("base64"));

  // 3. Edit preserves BOM & CRLF and supports legacy { oldText, newText } as well as multi-edit.
  const e1 = await tools.get("edit").execute(
    { path: "hello.txt", oldText: "line2", newText: "LINE_TWO" },
    { toolCallId: "tc-3" },
  );
  assert.equal(e1.text, "Successfully replaced 1 block(s) in hello.txt.");
  const afterEdit = envA._files.get("/workspace/hello.txt").toString("utf-8");
  assert.ok(afterEdit.startsWith("\uFEFFline1\r\nLINE_TWO\r\nline3\r\n"));

  // Overlapping edits are rejected cleanly.
  await assert.rejects(
    () => tools.get("edit").execute(
      { path: "hello.txt", edits: [{ oldText: "line1\nLINE_TWO", newText: "x" }, { oldText: "LINE_TWO\nline3", newText: "y" }] },
      { toolCallId: "tc-4" },
    ),
    /Edits overlap/,
  );

  // 4. Write creates parent directories and writes content.
  const w1 = await tools.get("write").execute({ path: "nested/out.txt", content: "created" }, { toolCallId: "tc-5" });
  assert.equal(w1.text, "Successfully wrote to nested/out.txt");
  assert.equal(envA._files.get("/workspace/nested/out.txt").toString("utf-8"), "created");
  assert.ok(envA._dirs.includes("/workspace/nested"));

  // 5. Bash rewrites secret placeholders, records usage, emits progress, and masks output.
  const progressEvents = [];
  const b1 = await tools.get("bash").execute(
    { command: "echo {{secret:API_TOKEN}}" },
    { toolCallId: "tc-6", onProgress: u => progressEvents.push(u.text) },
  );
  assert.equal(jobs._started.length, 1);
  assert.equal(jobs._started[0].spec.execCommand, 'echo "${JARVY_SECRET_API_TOKEN}"');
  assert.deepEqual(jobs._started[0].spec.secrets, { JARVY_SECRET_API_TOKEN: "SUPER_SECRET_42" });
  assert.equal(secrets._recorded.length, 1);
  assert.equal(progressEvents.length, 1);
  assert.match(b1.text, /JARVY_SECRET_API_TOKEN/);

  // 6. Switching environments triggers a new [env: ...] banner; bash_job never adds banner.
  active = { env: envB, name: "prod-ssh" };
  const bj = await tools.get("bash_job").execute({ action: "list" }, { toolCallId: "tc-7" });
  assert.ok(!bj.text.includes("[env:"));
  const r2 = await tools.get("read").execute({ path: "app.txt" }, { toolCallId: "tc-8" });
  assert.match(r2.text, /^\[env: prod-ssh \(\/remote\/app\)\]\nalpha\nbeta\ngamma$/);
});

test("PromptLog lives in shared and tracks incremental prompt diffs", () => {
  let parts = [{ name: "identity", text: "You are Bot A." }];
  const log = new PromptLog(() => parts);
  assert.equal(log.pending(() => parts), null);
  parts = [{ name: "identity", text: "You are Bot B." }];
  const change = log.pending(() => parts);
  assert.ok(change);
  assert.deepEqual(change.parts, ["identity"]);
  log.sent(change);
  assert.equal(log.pending(() => parts), null);
});

function createMockInbox() {
  const told = [];
  const runs = new Map();
  let pendingQueue = [];
  let pendingNotices = [];
  let runSeq = 0;

  const repository = {
    hasPending: () => pendingQueue.length > 0,
    run: id => runs.get(id),
    releaseUnsubmitted: id => runs.delete(id),
    submitted: id => { runs.get(id).state = "submitted"; },
    finish: (id, state) => { runs.get(id).state = state; },
  };

  const inbox = {
    botId: "bot-1",
    repository,
    pending: () => pendingQueue.length > 0 || pendingNotices.length > 0,
    reference: cwd => ({ botId: "bot-1", file: `${cwd}/session.jsonl`, sessionId: "s-1", persisted: false }),
    claim: selection => {
      if (!pendingQueue.length && !pendingNotices.length) return null;
      const inputs = pendingQueue.splice(0);
      const id = `run-${++runSeq}`;
      const run = { id, botId: "bot-1", state: "claimed", selection, createdAt: Date.now(), endedAt: null, errorCode: null };
      runs.set(id, run);
      return { run, inputs };
    },
    async prepare(batch) {
      if (batch.inputs.length) {
        const noticeIds = pendingNotices.map(n => n.id);
        pendingNotices = [];
        return { xml: `<batch inputs="${batch.inputs.join(",")}" notices="${noticeIds.join(",")}"/>`, notices: noticeIds, hasExternalWork: true };
      }
      if (!pendingNotices.length) return null;
      const ids = pendingNotices.map(n => n.id);
      pendingNotices = [];
      return { xml: `<notices ids="${ids.join(",")}"/>`, notices: ids, hasExternalWork: true };
    },
    notices: (_prompt, _steer) => {
      if (!pendingNotices.length) return null;
      return { xml: `<steer ids="${pendingNotices.map(n => n.id).join(",")}"/>`, ids: pendingNotices.map(n => n.id), hasExternalWork: true };
    },
    acknowledge: ids => { told.push(...ids); },
    tell: ids => {
      told.push(...ids);
      pendingNotices = pendingNotices.filter(n => !ids.includes(n.id));
    },
    _enqueueInput: text => { pendingQueue.push(text); },
    _enqueueNotice: id => { pendingNotices.push({ id }); },
    _told: told,
  };
  return inbox;
}

function createMockSession(backendKind, opts = {}) {
  const calls = { configure: [], prompt: [], steer: [], dispose: 0 };
  let releasePrompt;
  const session = {
    capabilities: {
      backendKind,
      nativeCompaction: opts.nativeCompaction ?? false,
      supportsSteer: opts.supportsSteer ?? true,
    },
    context: opts.context ?? { tokens: 120_000, contextWindow: 200_000, percent: 60, stale: false },
    thinkingLevel: opts.thinkingLevel ?? "medium",
    sessionId: `sid-${backendKind}`,
    sessionFile: `/tmp/${backendKind}.jsonl`,
    async prompt(xml) {
      calls.prompt.push(xml);
      if (opts.holdPrompt) {
        await new Promise(resolve => { releasePrompt = resolve; });
      }
      return { outcome: "completed" };
    },
    steer(xml) {
      calls.steer.push(xml);
      return true;
    },
    requestAbort() { releasePrompt?.(); },
    async configure(selection) {
      calls.configure.push(selection);
      return selection.thinkingLevel;
    },
    promptChange: () => null,
    promptTold: () => {},
    handoff: () => {},
    async dispose() { calls.dispose++; },
    _calls: calls,
    _releasePrompt: () => releasePrompt?.(),
  };
  return session;
}

function createRuntimeSetup(initialModel) {
  let currentModel = initialModel;
  const statuses = [];
  return {
    setup: {
      identity: () => ({ name: "Bot", description: "", persona: "", agent: false }),
      model: () => currentModel,
      workspace: { type: "computer", cwd: "/workspace", tempDir: "/workspace/temp" },
      home: () => ({ kind: "computer", cwd: "/workspace" }),
      tools: [],
      onStatus: s => statuses.push(s),
      onHistory: async () => {},
    },
    setModel: m => { currentModel = m; },
    statuses,
  };
}

test("AgentRuntime: same-backend changeModel configures in place; cross-backend disposes & recreates", async () => {
  const inbox = createMockInbox();
  const created = [];
  const piModel1 = { selection: { connectionId: "c1", modelId: "m1", thinkingLevel: "medium" }, credentialRef: "c1", backendKind: "pi" };
  const piModel2 = { selection: { connectionId: "c1", modelId: "m2", thinkingLevel: "high" }, credentialRef: "c1", backendKind: "pi" };
  const cliModel = { selection: { connectionId: "c2", modelId: "gemini-4-carbon-high", thinkingLevel: "auto" }, credentialRef: "c2", backendKind: "cli:agy" };

  const runtime = new AgentRuntime(inbox, async (_setup, model) => {
    const s = createMockSession(model.backendKind ?? "pi", {
      nativeCompaction: model.backendKind === "cli:agy",
      supportsSteer: model.backendKind !== "cli:agy",
    });
    created.push(s);
    return s;
  });

  const { setup } = createRuntimeSetup(piModel1);
  await runtime.start(setup);
  assert.equal(created.length, 1);
  assert.equal(created[0].capabilities.backendKind, "pi");

  // Same backend -> configure in place, no dispose.
  await runtime.changeModel(piModel2);
  assert.equal(created.length, 1);
  assert.equal(created[0]._calls.configure.length, 1);
  assert.equal(created[0]._calls.dispose, 0);

  // Cross backend while idle -> dispose Pi session, create CLI session.
  await runtime.changeModel(cliModel);
  assert.equal(created.length, 2);
  assert.equal(created[0]._calls.dispose, 1);
  assert.equal(created[1].capabilities.backendKind, "cli:agy");

  // nativeCompaction: contextUsage() returns null (no watermark), handoffPort().check returns native_compaction,
  // while UI status still receives live context figures.
  assert.equal(runtime.contextUsage(), null);
  const check = runtime.handoffPort().check(false);
  assert.equal(check.ok, false);
  assert.equal(check.code, "native_compaction");

  await runtime.stop();
  assert.equal(created[1]._calls.dispose, 1);
});

test("AgentRuntime: supportsSteer=false defers notices to next turn & mid-turn cross-backend switch swaps after turn", async () => {
  const inbox = createMockInbox();
  const created = [];
  const cliModel = { selection: { connectionId: "c2", modelId: "cli-m1", thinkingLevel: "auto" }, credentialRef: "c2", backendKind: "cli:agy" };
  const piModel = { selection: { connectionId: "c1", modelId: "pi-m1", thinkingLevel: "medium" }, credentialRef: "c1", backendKind: "pi" };

  const runtime = new AgentRuntime(inbox, async (_setup, model) => {
    const isCli = model.backendKind === "cli:agy";
    const s = createMockSession(model.backendKind ?? "pi", {
      nativeCompaction: isCli,
      supportsSteer: !isCli,
      holdPrompt: isCli,
    });
    created.push(s);
    return s;
  });

  const { setup } = createRuntimeSetup(cliModel);
  await runtime.start(setup);

  // Start a turn on CLI backend (supportsSteer: false).
  inbox._enqueueInput("msg-1");
  runtime.deliver("queue");
  await new Promise(r => setTimeout(r, 20));
  assert.equal(created[0]._calls.prompt.length, 1);

  // Enqueue a queued notice while turn is running: supportsSteer=false must NOT call session.steer().
  inbox._enqueueNotice(101);
  runtime.deliver("queue");
  await new Promise(r => setTimeout(r, 20));
  assert.equal(created[0]._calls.steer.length, 0);
  assert.ok(!inbox._told.includes(101));

  // Request cross-backend switch mid-turn: must NOT dispose active CLI session while turn is running.
  await runtime.changeModel(piModel);
  assert.equal(created.length, 1);
  assert.equal(created[0]._calls.dispose, 0);

  // Release the running CLI turn -> runtime disposes CLI session, recreates Pi session, and processes notice 101!
  created[0]._releasePrompt();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(created.length, 2);
  assert.equal(created[0]._calls.dispose, 1);
  assert.equal(created[1].capabilities.backendKind, "pi");
  assert.equal(created[1]._calls.prompt.length, 1);
  assert.match(created[1]._calls.prompt[0], /ids="101"/);

  await runtime.stop();
});
