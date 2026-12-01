import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { TerminalService } from "../.test-dist/server/service/terminals.js";

function makeFakePty() {
  let onDataCb = () => {};
  let resolveExit = () => {};
  const exited = new Promise(resolve => { resolveExit = resolve; });
  return {
    openPty: async (_envId, opts) => {
      onDataCb = opts.onData;
      return {
        cwd: "/tmp",
        shell: "bash",
        pty: {
          write: () => {},
          resize: () => {},
          close: () => resolveExit({ exitCode: 0 }),
          exited,
        },
      };
    },
    emit(text) { onDataCb(Buffer.from(text, "utf8")); },
    exit(code = 0) { resolveExit({ exitCode: code }); },
  };
}

function attachOverLocalWs(service, sessionId, wssOptions = {}) {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ noServer: true, ...wssOptions });
    let serverTcpBytes = 0;
    const srv = createServer();
    srv.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, ws => {
        const startBytes = socket.bytesWritten;
        socket.on("close", () => { serverTcpBytes = socket.bytesWritten - startBytes; });
        ws.jarvySocket = socket;
        ws.jarvyStartBytes = startBytes;
        service.attach(sessionId, ws);
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const url = `ws://127.0.0.1:${addr.port}/api/terminals/${sessionId}/ws`;
      const client = new WebSocket(url, { perMessageDeflate: true });
      const textFrames = [];
      const binaryFrames = [];
      const waiters = [];
      const notify = () => { while (waiters.length) waiters.shift()(); };
      client.on("message", (data, isBinary) => {
        if (isBinary) binaryFrames.push(Buffer.from(data));
        else textFrames.push(JSON.parse(data.toString("utf8")));
        notify();
      });
      client.once("open", () => {
        resolve({
          client,
          textFrames,
          binaryFrames,
          extensions: client.extensions,
          bytesWritten: () => {
            for (const ws of wss.clients) {
              if (ws.jarvySocket) return ws.jarvySocket.bytesWritten - ws.jarvyStartBytes;
            }
            return serverTcpBytes;
          },
          waitFor: async (pred, timeoutMs = 3000) => {
            const deadline = Date.now() + timeoutMs;
            while (!pred()) {
              const left = deadline - Date.now();
              if (left <= 0) throw new Error("Timed out waiting for WebSocket condition");
              await new Promise(ok => {
                const timer = setTimeout(ok, Math.min(left, 50));
                waiters.push(() => { clearTimeout(timer); ok(); });
              });
            }
          },
          close: () => new Promise(done => {
            client.terminate();
            wss.close(() => srv.close(() => done()));
          }),
        });
      });
      client.once("error", reject);
    });
  });
}

test("TerminalService coalesces rapid PTY micro-chunks within 16ms and preserves exact byte order", async () => {
  const fake = makeFakePty();
  const service = new TerminalService({ openPty: fake.openPty, changed: () => {} });
  const session = await service.create("env-1", { cols: 80, rows: 24 });
  const link = await attachOverLocalWs(service, session.id);
  try {
    await link.waitFor(() => link.textFrames.some(m => m.t === "snapshot"));

    // Emit 25 tiny chunks synchronously in a single turn.
    const expected = [];
    for (let i = 0; i < 25; i++) {
      const piece = `chunk-${i};`;
      expected.push(piece);
      fake.emit(piece);
    }

    await link.waitFor(() => Buffer.concat(link.binaryFrames).toString("utf8").includes("chunk-24;"));
    assert.equal(Buffer.concat(link.binaryFrames).toString("utf8"), expected.join(""));
    assert.ok(link.binaryFrames.length <= 2, `expected <= 2 coalesced frames, got ${link.binaryFrames.length}`);
  } finally {
    await link.close();
    service.closeAll();
  }
});

test("TerminalService pause stops live traffic and resume resyncs latest screen via snapshot", async () => {
  const fake = makeFakePty();
  const service = new TerminalService({ openPty: fake.openPty, changed: () => {} });
  const session = await service.create("env-1", { cols: 80, rows: 24 });
  const link = await attachOverLocalWs(service, session.id);
  try {
    await link.waitFor(() => link.textFrames.filter(m => m.t === "snapshot").length === 1);

    // Pause stream (simulating hidden tab or minimized window).
    link.client.send(JSON.stringify({ t: "pause" }));
    await new Promise(r => setTimeout(r, 40));
    const binBefore = link.binaryFrames.length;

    // Stream heavy output while paused -> client must receive zero binary frames.
    for (let i = 0; i < 40; i++) {
      fake.emit(`\x1b[38;2;120;200;255mhidden-line-${i}\x1b[0m\r\n`);
    }
    await new Promise(r => setTimeout(r, 80));
    assert.equal(link.binaryFrames.length, binBefore, "paused client must receive zero live frames");

    // Resume -> server immediately sends a fresh snapshot containing the missed output.
    link.client.send(JSON.stringify({ t: "resume" }));
    await link.waitFor(() => link.textFrames.filter(m => m.t === "snapshot").length === 2);
    const snap = link.textFrames.filter(m => m.t === "snapshot")[1];
    assert.match(snap.data, /hidden-line-39/);

    // Subsequent live output resumes normally.
    fake.emit("LIVE_AFTER_RESUME\r\n");
    await link.waitFor(() => Buffer.concat(link.binaryFrames).toString("utf8").includes("LIVE_AFTER_RESUME"));
  } finally {
    await link.close();
    service.closeAll();
  }
});

test("perMessageDeflate cuts realistic TrueColor ANSI TUI terminal traffic by >85% on the wire", async () => {
  const fake = makeFakePty();
  const service = new TerminalService({ openPty: fake.openPty, changed: () => {} });
  const session = await service.create("env-1", { cols: 120, rows: 35 });
  const link = await attachOverLocalWs(service, session.id, {
    perMessageDeflate: {
      zlibDeflateOptions: { level: 3, memLevel: 7 },
      zlibInflateOptions: { chunkSize: 16 * 1024 },
      clientNoContextTakeover: false,
      serverNoContextTakeover: false,
      serverMaxWindowBits: 12,
      clientMaxWindowBits: 12,
      concurrencyLimit: 10,
      threshold: 128,
    },
  });
  try {
    assert.ok(link.extensions.includes("permessage-deflate"), `expected permessage-deflate, got ${link.extensions}`);
    await link.waitFor(() => link.textFrames.some(m => m.t === "snapshot"));

    const startBytes = link.bytesWritten();
    let rawBytes = 0;
    const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    for (let frame = 0; frame < 20; frame++) {
      let tui = "\x1b[H";
      for (let row = 0; row < 25; row++) {
        tui += `\x1b[38;2;140;180;255m│\x1b[0m \x1b[38;2;200;220;240m[${spinner[frame % spinner.length]}] Zellij Pane Row ${String(row).padStart(2, "0")}  frame=${frame}  status=running                    \x1b[38;2;140;180;255m│\x1b[0m\r\n`;
      }
      rawBytes += Buffer.byteLength(tui, "utf8");
      fake.emit(tui);
      await new Promise(r => setTimeout(r, 20));
    }
    await link.waitFor(() => Buffer.concat(link.binaryFrames).toString("utf8").includes("frame=19"));
    await new Promise(r => setTimeout(r, 40));

    const wireBytes = link.bytesWritten() - startBytes;
    const ratio = wireBytes / rawBytes;
    assert.ok(ratio < 0.15, `expected compressed wire bytes <15% of raw (${wireBytes} / ${rawBytes} = ${(ratio * 100).toFixed(1)}%)`);
  } finally {
    await link.close();
    service.closeAll();
  }
});
