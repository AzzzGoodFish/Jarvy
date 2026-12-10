import { randomUUID } from "node:crypto";
import xtermHeadless from "@xterm/headless";
import xtermSerialize from "@xterm/addon-serialize";
import type { WebSocket, RawData } from "ws";
import type { TerminalClientMessage, TerminalServerMessage, TerminalSession, TerminalShell, TerminalState } from "../../contract/terminal.js";
import { ChatError } from "../shared/chat.js";
import type { PtyHandle, PtyOpenOptions } from "../shared/terminal.js";
import { trackMissingModes } from "./terminal-modes.js";

const { Terminal } = xtermHeadless;
const { SerializeAddon } = xtermSerialize;

type HeadlessTerminal = InstanceType<typeof Terminal>;
type HeadlessSerialize = InstanceType<typeof SerializeAddon>;

const SCROLLBACK = 5000;
const FOREGROUND_POLL_MS = 4000;
/** Server-side WebSocket heartbeat: keeps NAT/proxy sessions alive while paused and reaps dead half-open viewers. */
const WS_HEARTBEAT_INTERVAL_MS = 20_000;
/** Coalescing window for live PTY stdout frames (~60 fps): reduces WS/TLS overhead and boosts permessage-deflate ratio. */
const FLUSH_INTERVAL_MS = 16;
/** Immediate flush threshold so large stdout bursts stay responsive without waiting for the 16 ms timer. */
const FLUSH_BYTES = 32 * 1024;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const SHELL_NAMES = new Set(["bash", "-bash", "sh", "-sh", "zsh", "-zsh", "fish", "dash", "ash", "pwsh", "powershell", "cmd"]);

export interface TerminalDependencies {
  openPty(environmentId: string, options: PtyOpenOptions): Promise<{ pty: PtyHandle; cwd: string; shell?: TerminalShell }>;
  changed(): void;
}

export const clampCols = (value: unknown) => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : DEFAULT_COLS;
  return Math.max(20, Math.min(400, n));
};
export const clampRows = (value: unknown) => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : DEFAULT_ROWS;
  return Math.max(5, Math.min(160, n));
};
export const cleanName = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 60) : "";
export const cleanShell = (value: unknown): TerminalShell | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "bash" || value === "powershell" || value === "cmd") return value;
  throw new ChatError(400, "shell must be bash, powershell or cmd");
};
export const cleanCwd = (value: unknown): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ChatError(400, "cwd must be a string");
  // Never trim: leading/trailing spaces are valid POSIX directory characters and trimming can retarget a sibling directory.
  if (value.length > 1000 || /[\x00-\x1f]/.test(value)) throw new ChatError(400, "Invalid cwd");
  return value;
};

const DEFAULT_ENV: Record<string, string> = {
  TERM: "xterm-256color",
  COLORTERM: "truecolor",
};

/** Per-viewer snapshot/live ordering, pause state, liveness flag, and 16 ms output coalescing buffer. */
interface ClientState {
  ready: boolean;
  paused: boolean;
  alive: boolean;
  pending: Buffer[];
  batch: Buffer[];
  batchBytes: number;
  barrier: number;
  sessionHash?: string;
}

export class ManagedTerminal {
  readonly id: string;
  readonly environmentId: string;
  name: string;
  state: TerminalState = "running";
  cols: number;
  rows: number;
  cwd = "";
  shell: TerminalShell | undefined;
  foreground: string | undefined;
  exitCode: number | null = null;
  exitReason: string | undefined;
  readonly createdAt = Date.now();
  private readonly requestedShell: TerminalShell | undefined;
  private readonly requestedCwd: string | undefined;
  private pty: PtyHandle | null = null;
  private headless: HeadlessTerminal;
  private serialize: HeadlessSerialize;
  private modeSuffix: () => string;
  private readonly clients = new Map<WebSocket, ClientState>();
  private disposed = false;
  private restarting = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private generation = 0;
  private nextGen = 0;

  constructor(
    environmentId: string,
    name: string,
    cols: number,
    rows: number,
    private readonly onChanged: () => void,
    requestedShell?: TerminalShell,
    requestedCwd?: string,
  ) {
    this.id = randomUUID();
    this.environmentId = environmentId;
    this.name = name;
    this.cols = cols;
    this.rows = rows;
    this.requestedShell = requestedShell;
    this.requestedCwd = requestedCwd;
    const { headless, serialize, modeSuffix } = this.makeHeadless(cols, rows);
    this.headless = headless;
    this.serialize = serialize;
    this.modeSuffix = modeSuffix;
  }

  get isDisposed(): boolean { return this.disposed; }

  private makeHeadless(cols: number, rows: number): { headless: HeadlessTerminal; serialize: HeadlessSerialize; modeSuffix: () => string } {
    const headless = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    const serialize = new SerializeAddon();
    headless.loadAddon(serialize);
    return { headless, serialize, modeSuffix: trackMissingModes(headless) };
  }

  view(): TerminalSession {
    return {
      id: this.id,
      environmentId: this.environmentId,
      name: this.name,
      state: this.state,
      cols: this.cols,
      rows: this.rows,
      cwd: this.cwd,
      ...(this.shell ? { shell: this.shell } : {}),
      ...(this.foreground ? { foreground: this.foreground } : {}),
      exitCode: this.exitCode,
      ...(this.exitReason ? { exitReason: this.exitReason } : {}),
      createdAt: this.createdAt,
      attachedCount: this.clients.size,
    };
  }

  /** Initial PTY open for a newly created terminal. */
  async start(openPty: TerminalDependencies["openPty"]): Promise<void> {
    await this.openStaged(openPty, this.cols, this.rows, false);
  }

  /** Restarts an exited terminal in place: stages the replacement PTY before committing so failures keep the old
   * scrollback and exited state intact. Rejects if still running or another restart is already in progress. */
  async restart(openPty: TerminalDependencies["openPty"], nextCols: number, nextRows: number): Promise<void> {
    if (this.disposed) throw new ChatError(404, "Terminal not found", "terminal_missing");
    if (this.restarting) throw new ChatError(409, "Terminal is already restarting");
    if (this.state !== "exited") throw new ChatError(409, "Terminal is still running");
    this.restarting = true;
    try {
      await this.openStaged(openPty, nextCols, nextRows, true);
    } finally {
      this.restarting = false;
    }
  }

  private async openStaged(openPty: TerminalDependencies["openPty"], cols: number, rows: number, replace: boolean): Promise<void> {
    if (this.disposed) throw new ChatError(404, "Terminal not found", "terminal_missing");
    const gen = ++this.nextGen;
    const staged: Buffer[] = [];
    let committed = false;

    const { pty, cwd, shell } = await openPty(this.environmentId, {
      cwd: this.requestedCwd ?? "",
      ...(this.requestedShell ? { shell: this.requestedShell } : {}),
      cols,
      rows,
      env: DEFAULT_ENV,
      onData: chunk => {
        if (this.disposed) return;
        if (!committed) {
          staged.push(chunk);
          return;
        }
        if (this.generation !== gen) return;
        this.handleLiveData(chunk);
      },
    });

    if (this.disposed) {
      pty.close();
      throw new ChatError(404, "Terminal not found", "terminal_missing");
    }

    // Commit synchronously once the replacement PTY is open so failed opens never corrupt state or scrollback.
    if (replace) {
      const next = this.makeHeadless(cols, rows);
      for (const chunk of staged) next.headless.write(chunk);
      this.headless.dispose();
      this.headless = next.headless;
      this.serialize = next.serialize;
      this.modeSuffix = next.modeSuffix;
      this.cols = cols;
      this.rows = rows;
    } else {
      for (const chunk of staged) this.headless.write(chunk);
    }

    this.generation = gen;
    this.pty = pty;
    this.cwd = cwd;
    this.shell = shell;
    this.state = "running";
    this.exitCode = null;
    this.exitReason = undefined;
    this.foreground = undefined;
    committed = true;
    this.startPolling(gen);

    if (replace) {
      // Establish a fresh snapshot/live boundary for every active viewer (paused viewers resync on resume).
      for (const [ws, client] of this.clients) {
        if (!client.paused) this.queueSnapshot(ws, client);
      }
    }

    void pty.exited.then(exit => {
      if (this.disposed || this.generation !== gen) return;
      this.stopPolling();
      this.flushAllBatches();
      this.pty = null;
      this.state = "exited";
      this.exitCode = exit.exitCode;
      this.exitReason = exit.reason;
      this.foreground = undefined;
      this.broadcast({ t: "exit", exitCode: exit.exitCode, ...(exit.reason ? { reason: exit.reason } : {}) });
      this.onChanged();
    });
  }

  attach(ws: WebSocket, sessionHash?: string): void {
    if (this.disposed) { ws.close(1001, "Terminal closed"); return; }
    const client: ClientState = {
      ready: false,
      paused: false,
      alive: true,
      pending: [],
      batch: [],
      batchBytes: 0,
      barrier: 0,
      ...(sessionHash ? { sessionHash } : {}),
    };
    this.clients.set(ws, client);
    this.startHeartbeat();
    this.queueSnapshot(ws, client);
    this.onChanged();

    ws.on("pong", () => { client.alive = true; });
    ws.on("message", (raw: RawData, binary: boolean) => {
      if (this.disposed) return;
      client.alive = true;
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)]);
      if (binary) {
        if (this.state === "running") this.pty?.write(bytes);
        return;
      }
      let message: TerminalClientMessage;
      try { message = JSON.parse(bytes.toString("utf8")) as TerminalClientMessage; } catch { return; }
      if (message.t === "resize") {
        this.resize(clampCols(message.cols), clampRows(message.rows));
      } else if (message.t === "ping") {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "pong" } satisfies TerminalServerMessage));
      } else if (message.t === "pause") {
        client.paused = true;
        client.ready = false;
        client.pending = [];
        client.batch = [];
        client.batchBytes = 0;
        client.barrier++;
      } else if (message.t === "resume") {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "pong" } satisfies TerminalServerMessage));
        if (!client.paused) return;
        client.paused = false;
        this.queueSnapshot(ws, client);
      }
    });

    const detach = () => {
      if (!this.clients.delete(ws)) return;
      if (!this.clients.size) this.stopHeartbeat();
      this.onChanged();
    };
    ws.on("close", detach);
    ws.on("error", () => { detach(); ws.terminate(); });
  }

  disconnectSessions(revokedHashes: Set<string>): void {
    for (const [ws, client] of [...this.clients.entries()]) {
      if (client.sessionHash && revokedHashes.has(client.sessionHash)) {
        try { ws.close(4001, "Session revoked"); } catch { ws.terminate(); }
      }
    }
  }

  resize(cols: number, rows: number): void {
    if (this.disposed || (cols === this.cols && rows === this.rows)) return;
    this.cols = cols;
    this.rows = rows;
    this.headless.resize(cols, rows);
    if (this.state === "running") this.pty?.resize(cols, rows);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPolling();
    this.stopFlushTimer();
    this.stopHeartbeat();
    const pty = this.pty;
    this.pty = null;
    pty?.close();
    for (const ws of this.clients.keys()) {
      try { ws.close(1000, "Terminal closed"); } catch {}
    }
    this.clients.clear();
    this.headless.dispose();
  }

  private handleLiveData(chunk: Buffer): void {
    this.headless.write(chunk);
    let needTimer = false;
    for (const [ws, client] of this.clients) {
      if (client.paused || ws.readyState !== ws.OPEN) continue;
      if (!client.ready) {
        client.pending.push(chunk);
        continue;
      }
      client.batch.push(chunk);
      client.batchBytes += chunk.length;
      if (client.batchBytes >= FLUSH_BYTES) {
        this.flushClient(ws, client);
      } else {
        needTimer = true;
      }
    }
    if (needTimer && !this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushAllBatches();
      }, FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  private flushClient(ws: WebSocket, client: ClientState): void {
    if (!client.batch.length) return;
    const payload = client.batch.length === 1 ? client.batch[0]! : Buffer.concat(client.batch, client.batchBytes);
    client.batch = [];
    client.batchBytes = 0;
    if (!client.paused && ws.readyState === ws.OPEN) ws.send(payload);
  }

  private flushAllBatches(): void {
    this.stopFlushTimer();
    for (const [ws, client] of this.clients) {
      this.flushClient(ws, client);
    }
  }

  private stopFlushTimer(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
  }

  /** Establishes a single ordered snapshot/live boundary per viewer: any chunk queued into `headless` after this
   * barrier is buffered in `client.pending` and flushed immediately after the `snapshot` frame, delivering every
   * subsequent chunk exactly once and never before the snapshot. */
  private queueSnapshot(ws: WebSocket, client: ClientState): void {
    client.ready = false;
    client.pending = [];
    client.batch = [];
    client.batchBytes = 0;
    const barrier = ++client.barrier;
    const targetHeadless = this.headless;
    const targetSerialize = this.serialize;
    const targetModeSuffix = this.modeSuffix;
    targetHeadless.write("", () => {
      if (this.disposed || client.paused || this.headless !== targetHeadless || this.clients.get(ws) !== client || client.barrier !== barrier || ws.readyState !== ws.OPEN) return;
      const data = targetSerialize.serialize({ scrollback: SCROLLBACK }) + targetModeSuffix();
      const msg: TerminalServerMessage = {
        t: "snapshot",
        cols: this.cols,
        rows: this.rows,
        data,
        state: this.state,
        exitCode: this.exitCode,
        ...(this.exitReason ? { exitReason: this.exitReason } : {}),
        ...(this.foreground ? { foreground: this.foreground } : {}),
      };
      ws.send(JSON.stringify(msg));
      if (client.pending.length && ws.readyState === ws.OPEN) {
        ws.send(client.pending.length === 1 ? client.pending[0]! : Buffer.concat(client.pending));
      }
      client.pending = [];
      client.ready = true;
    });
  }

  private broadcast(message: TerminalServerMessage): void {
    const text = JSON.stringify(message);
    for (const [ws, client] of this.clients) {
      // Non-ready or paused clients observe the latest state/foreground inside their next snapshot frame.
      if (!client.paused && client.ready && ws.readyState === ws.OPEN) ws.send(text);
    }
  }

  private startPolling(gen: number): void {
    this.stopPolling();
    if (!this.pty?.foreground) return;
    this.pollTimer = setInterval(() => {
      if (this.disposed || this.generation !== gen || !this.pty?.foreground) return;
      void this.pty.foreground().then(name => {
        if (this.disposed || this.generation !== gen) return;
        const normalized = name && !SHELL_NAMES.has(name.toLowerCase()) ? name.slice(0, 40) : undefined;
        if (normalized !== this.foreground) {
          this.foreground = normalized;
          this.broadcast({ t: "title", ...(normalized ? { foreground: normalized } : {}) });
          this.onChanged();
        }
      }).catch(() => {});
    }, FOREGROUND_POLL_MS);
    this.pollTimer.unref();
  }

  private stopPolling(): void {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.disposed || !this.clients.size) {
        this.stopHeartbeat();
        return;
      }
      let removed = false;
      for (const [ws, client] of [...this.clients.entries()]) {
        if (ws.readyState !== ws.OPEN) continue;
        if (!client.alive) {
          this.clients.delete(ws);
          removed = true;
          try { ws.terminate(); } catch {}
          continue;
        }
        client.alive = false;
        try {
          ws.ping();
        } catch {
          this.clients.delete(ws);
          removed = true;
          try { ws.terminate(); } catch {}
        }
      }
      if (!this.clients.size) this.stopHeartbeat();
      if (removed) this.onChanged();
    }, WS_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }
}
