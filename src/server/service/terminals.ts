import type { WebSocket } from "ws";
import type { TerminalSession } from "../../contract/terminal.js";
import { ChatError } from "../shared/chat.js";
import {
  clampCols, clampRows, cleanCwd, cleanName, cleanShell, ManagedTerminal, type TerminalDependencies,
} from "./terminal-session.js";

export type { TerminalDependencies };

const MAX_PER_ENV = 16;
const MAX_TOTAL = 64;

/** Manages persistent interactive terminals across all work environments (A103).
 * Sessions live in memory on the Jarvy server with a headless virtual terminal (`@xterm/headless`) so network drops,
 * page switches and tab closes leave running shells and TUI tools intact. */
export class TerminalService {
  private readonly sessions = new Map<string, ManagedTerminal>();
  /** Reservations for terminals currently awaiting `openPty`, counted against limits and cancelled on teardown. */
  private readonly pending = new Map<string, ManagedTerminal>();
  private readonly counters = new Map<string, number>();

  constructor(private readonly deps: TerminalDependencies) {}

  list(environmentId?: string): TerminalSession[] {
    const all = [...this.sessions.values()];
    const filtered = environmentId ? all.filter(item => item.environmentId === environmentId) : all;
    return filtered.sort((a, b) => a.createdAt - b.createdAt).map(item => item.view());
  }

  get(id: string): TerminalSession {
    return this.need(id).view();
  }

  async create(environmentId: string, options: { name?: unknown; cols?: unknown; rows?: unknown; shell?: unknown; cwd?: unknown } = {}): Promise<TerminalSession> {
    if (!environmentId || typeof environmentId !== "string") throw new ChatError(400, "environmentId is required");
    const requestedShell = cleanShell(options.shell);
    const requestedCwd = cleanCwd(options.cwd);
    if (this.sessions.size + this.pending.size >= MAX_TOTAL) {
      throw new ChatError(409, `At most ${MAX_TOTAL} terminals may be open at once`, "terminal_limit");
    }
    const envCount = this.countForEnvironment(environmentId);
    if (envCount >= MAX_PER_ENV) {
      throw new ChatError(409, `At most ${MAX_PER_ENV} terminals may be open per environment`, "terminal_limit");
    }
    const next = (this.counters.get(environmentId) ?? 0) + 1;
    this.counters.set(environmentId, next);
    const name = cleanName(options.name) || `Terminal ${next}`;
    const cols = clampCols(options.cols), rows = clampRows(options.rows);
    const session = new ManagedTerminal(environmentId, name, cols, rows, () => this.deps.changed(), requestedShell, requestedCwd);
    this.pending.set(session.id, session);
    try {
      await session.start(this.deps.openPty);
    } catch (error) {
      this.pending.delete(session.id);
      session.dispose();
      throw error;
    }
    if (!this.pending.delete(session.id) || session.isDisposed) {
      session.dispose();
      throw new ChatError(409, "Environment was closed while starting terminal");
    }
    this.sessions.set(session.id, session);
    this.deps.changed();
    return session.view();
  }

  rename(id: string, name: unknown): TerminalSession {
    const session = this.need(id);
    const cleaned = cleanName(name);
    if (!cleaned) throw new ChatError(400, "A terminal name is required");
    session.name = cleaned;
    this.deps.changed();
    return session.view();
  }

  async restart(id: string, options: { cols?: unknown; rows?: unknown } = {}): Promise<TerminalSession> {
    const session = this.need(id);
    const cols = options.cols !== undefined ? clampCols(options.cols) : session.cols;
    const rows = options.rows !== undefined ? clampRows(options.rows) : session.rows;
    await session.restart(this.deps.openPty, cols, rows);
    this.deps.changed();
    return session.view();
  }

  close(id: string): void {
    const session = this.need(id);
    this.sessions.delete(id);
    session.dispose();
    this.deps.changed();
  }

  /** Closes every open or pending terminal belonging to an environment that was stopped, reset, switched or deleted. */
  closeForEnvironment(environmentId: string): void {
    let removed = false;
    for (const [id, session] of [...this.pending.entries()]) {
      if (session.environmentId !== environmentId) continue;
      this.pending.delete(id);
      session.dispose();
    }
    for (const [id, session] of [...this.sessions.entries()]) {
      if (session.environmentId !== environmentId) continue;
      this.sessions.delete(id);
      session.dispose();
      removed = true;
    }
    if (removed) this.deps.changed();
  }

  has(id: string): boolean { return this.sessions.has(id); }

  attach(id: string, ws: WebSocket, sessionHash?: string): void {
    const session = this.sessions.get(id);
    if (!session) { ws.close(4404, "Terminal not found"); return; }
    session.attach(ws, sessionHash);
  }

  /** Immediately disconnects interactive terminal WebSockets tied to revoked or logged-out owner sessions (F6). */
  disconnectSessions(revokedHashes: Set<string>): void {
    for (const session of this.sessions.values()) session.disconnectSessions(revokedHashes);
  }

  closeAll(): void {
    for (const session of this.pending.values()) session.dispose();
    this.pending.clear();
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
  }

  private countForEnvironment(environmentId: string): number {
    let count = 0;
    for (const item of this.sessions.values()) if (item.environmentId === environmentId) count++;
    for (const item of this.pending.values()) if (item.environmentId === environmentId) count++;
    return count;
  }

  private need(id: string): ManagedTerminal {
    const session = this.sessions.get(id);
    if (!session) throw new ChatError(404, "Terminal not found", "terminal_missing");
    return session;
  }
}
