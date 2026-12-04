import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import type { HealthLogEntry, HealthLogLevel, HealthLogsResponse } from "../../../contract/health.js";
import { redactHealthText, sanitizeMeta } from "./redact.js";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ROTATED_FILES = 4; // active + 4 rotated = 5 files (10 MB cap)
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MEMORY_RING_LIMIT = 800;
const TAGGED_INFO_RE = /^\[(cloud|shutdown|runtime|agent-cache|cli|device|api|health|security|update|chat|bot)\b/i;
const MODULE_PREFIX_RE = /^\[([a-z0-9_.:-]+)(?:\s+[^\]]*)?\]\s*/i;

export interface LogQuery {
  readonly level?: HealthLogLevel;
  readonly module?: string;
  readonly q?: string;
  readonly limit?: number;
  readonly before?: number;
}

/** Local-only rolling structured server logger under `<dataDir>/logs/server.jsonl` (A118). */
export class ServerLogger {
  private readonly dir: string;
  private readonly activePath: string;
  private readonly entries: HealthLogEntry[] = [];
  private readonly modules = new Set<string>();
  private nextId = 1;
  private currentBytes = 0;
  private inTap = false;
  private origLog: typeof console.log | null = null;
  private origWarn: typeof console.warn | null = null;
  private origError: typeof console.error | null = null;

  constructor(dataDir: string, private readonly onEntry?: (entry: HealthLogEntry) => void) {
    this.dir = join(dataDir, "logs");
    this.activePath = join(this.dir, "server.jsonl");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.pruneOldFiles();
    this.loadRecentFromDisk();
  }

  private pruneOldFiles(): void {
    const cutoff = Date.now() - MAX_AGE_MS;
    try {
      for (const name of readdirSync(this.dir)) {
        if (!name.startsWith("server.jsonl.")) continue;
        const full = join(this.dir, name);
        try {
          if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  private loadRecentFromDisk(): void {
    try {
      if (!existsSync(this.activePath)) return;
      const st = statSync(this.activePath);
      this.currentBytes = st.size;
      const raw = readFileSync(this.activePath, "utf8");
      const lines = raw.trim().split("\n").filter(Boolean);
      const tail = lines.slice(-MEMORY_RING_LIMIT);
      for (const line of tail) {
        try {
          const parsed = JSON.parse(line) as Partial<HealthLogEntry>;
          if (typeof parsed.at !== "number" || typeof parsed.message !== "string") continue;
          const level: HealthLogLevel = parsed.level === "error" || parsed.level === "warn" ? parsed.level : "info";
          const mod = typeof parsed.module === "string" && parsed.module ? parsed.module : "server";
          const id = typeof parsed.id === "number" && parsed.id >= this.nextId ? parsed.id : this.nextId;
          this.nextId = Math.max(this.nextId, id + 1);
          this.modules.add(mod);
          this.entries.push({
            id,
            at: parsed.at,
            level,
            module: mod,
            message: parsed.message,
            ...(parsed.meta ? { meta: parsed.meta } : {}),
          });
        } catch { /* skip corrupt line */ }
      }
    } catch { /* ignore */ }
  }

  private rotateIfNeeded(addBytes: number): void {
    if (this.currentBytes + addBytes < MAX_FILE_BYTES) return;
    try {
      for (let i = MAX_ROTATED_FILES; i >= 1; i--) {
        const src = i === 1 ? this.activePath : `${this.activePath}.${i - 1}`;
        const dst = `${this.activePath}.${i}`;
        if (existsSync(src)) renameSync(src, dst);
      }
      this.currentBytes = 0;
      this.pruneOldFiles();
    } catch { /* best-effort rotation */ }
  }

  write(level: HealthLogLevel, module: string, message: string, meta?: Record<string, unknown>, mirrorConsole = false): HealthLogEntry {
    const cleanMod = module.toLowerCase().replace(/[^a-z0-9_.:-]/g, "").slice(0, 32) || "server";
    const cleanMsg = redactHealthText(message);
    const cleanMeta = sanitizeMeta(meta);
    const entry: HealthLogEntry = {
      id: this.nextId++,
      at: Date.now(),
      level,
      module: cleanMod,
      message: cleanMsg,
      ...(cleanMeta ? { meta: cleanMeta } : {}),
    };
    this.modules.add(cleanMod);
    this.entries.push(entry);
    if (this.entries.length > MEMORY_RING_LIMIT) {
      this.entries.splice(0, this.entries.length - MEMORY_RING_LIMIT);
    }

    const line = `${JSON.stringify(entry)}\n`;
    const byteLen = Buffer.byteLength(line, "utf8");
    this.rotateIfNeeded(byteLen);
    try {
      appendFileSync(this.activePath, line, { mode: 0o600 });
      this.currentBytes += byteLen;
    } catch { /* disk full or read-only: keep in memory ring */ }

    if (mirrorConsole) {
      const fn = level === "error" ? (this.origError ?? console.error)
        : level === "warn" ? (this.origWarn ?? console.warn)
          : (this.origLog ?? console.log);
      fn(`[${cleanMod}] ${cleanMsg}`);
    }

    this.onEntry?.(entry);
    return entry;
  }

  /** Tees existing `console.warn` / `console.error` and tagged operational `console.log` lines into structured logs. */
  installConsoleTap(): void {
    if (this.origLog) return;
    this.origLog = console.log.bind(console);
    this.origWarn = console.warn.bind(console);
    this.origError = console.error.bind(console);

    const capture = (level: HealthLogLevel, args: unknown[], onlyTagged: boolean) => {
      if (this.inTap) return;
      const text = format(...args).trim();
      if (!text) return;
      if (onlyTagged && !TAGGED_INFO_RE.test(text)) return;
      // Ignore noisy Node experimental warnings already silenced in CLI launcher.
      if (text.includes("UNDICI-EHPA") || text.includes("ExperimentalWarning: SQLite")) return;
      const modMatch = MODULE_PREFIX_RE.exec(text);
      const mod = modMatch ? modMatch[1]! : "server";
      const body = modMatch ? text.slice(modMatch[0].length).trim() || text : text;
      this.inTap = true;
      try {
        this.write(level, mod, body);
      } finally {
        this.inTap = false;
      }
    };

    console.log = (...args: unknown[]) => {
      this.origLog?.(...args);
      capture("info", args, true);
    };
    console.warn = (...args: unknown[]) => {
      this.origWarn?.(...args);
      capture("warn", args, false);
    };
    console.error = (...args: unknown[]) => {
      this.origError?.(...args);
      capture("error", args, false);
    };
  }

  uninstallConsoleTap(): void {
    if (!this.origLog) return;
    console.log = this.origLog;
    console.warn = this.origWarn!;
    console.error = this.origError!;
    this.origLog = null;
    this.origWarn = null;
    this.origError = null;
  }

  query(q: LogQuery = {}): HealthLogsResponse {
    const limit = Math.max(1, Math.min(200, q.limit ?? 80));
    const needle = q.q?.trim().toLowerCase() ?? "";
    const modFilter = q.module?.trim().toLowerCase() ?? "";
    const matched: HealthLogEntry[] = [];

    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]!;
      if (q.before !== undefined && entry.id >= q.before) continue;
      if (q.level && entry.level !== q.level) continue;
      if (modFilter && entry.module !== modFilter) continue;
      if (needle && !entry.message.toLowerCase().includes(needle) && !entry.module.toLowerCase().includes(needle)) continue;
      matched.push(entry);
      if (matched.length > limit) break;
    }

    const hasMore = matched.length > limit;
    const page = hasMore ? matched.slice(0, limit) : matched;
    return {
      entries: page,
      modules: [...this.modules].sort(),
      hasMore,
      nextBefore: hasMore ? (page.at(-1)?.id ?? null) : null,
    };
  }

  recentErrors(limit = 50): HealthLogEntry[] {
    const out: HealthLogEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.entries[i]!;
      if (e.level === "error" || e.level === "warn") out.push(e);
    }
    return out;
  }
}
