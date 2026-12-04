import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import type {
  HealthDiagnosticSnapshot,
  HealthLevel,
  HealthLogEntry,
  HealthLogLevel,
  HealthLogsResponse,
  HealthOverview,
  HealthRuntimeMetrics,
  HealthSample,
  HealthStorageBreakdown,
} from "../../contract/health.js";
import type { CloudSyncStatus } from "../shared/cloud-storage.js";
import { ServerLogger, type LogQuery } from "../infra/health/logger.js";
import { collectMemoryAndProcesses, type ProcessHint } from "../infra/health/process-stats.js";
import { scanHealthStorage } from "../infra/health/storage-scan.js";
import { HealthStore } from "../infra/health/store.js";

const SAMPLE_INTERVAL_MS = 60_000;
const STORAGE_SCAN_INTERVAL_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MB = 1024 * 1024;

export interface HealthServiceDeps {
  readonly dataDir: string;
  readonly version: string;
  readonly botNames: () => ReadonlyMap<string, string>;
  readonly activeBots: () => number;
  readonly connectedDevices: () => number;
  readonly processHints: () => readonly ProcessHint[];
  readonly cloudStatus: () => CloudSyncStatus;
}

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0;
  return Math.round((ns / 1e6) * 10) / 10;
}

function formatMb(bytes: number): number {
  return Math.round((bytes / MB) * 10) / 10;
}

/** Local-only backend health observability service: memory/process attribution, 24h pre-mortem samples,
 * storage breakdown, threshold events, and rolling structured server logs (A118). */
export class HealthService {
  readonly startedAt = Date.now();
  readonly logger: ServerLogger;
  private readonly store: HealthStore;
  private readonly elMonitor: IntervalHistogram;
  private sampleTimer?: ReturnType<typeof setInterval>;
  private storageTimer?: ReturnType<typeof setInterval>;
  private storageCache: HealthStorageBreakdown | null = null;
  private storageScanInFlight: Promise<HealthStorageBreakdown> | null = null;
  private started = false;
  private cloudErrorTimes: number[] = [];
  private networkErrorTimes: number[] = [];
  private apiErrorTimes: number[] = [];

  constructor(private readonly deps: HealthServiceDeps) {
    this.store = new HealthStore(deps.dataDir);
    this.logger = new ServerLogger(deps.dataDir, entry => this.observeLog(entry));
    this.elMonitor = monitorEventLoopDelay({ resolution: 20 });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.elMonitor.enable();
    this.logger.installConsoleTap();

    const prev = this.store.markRunning(this.startedAt, this.deps.version);
    if (prev) {
      this.store.recordEvent({
        level: "critical",
        kind: "unclean_shutdown",
        module: "server",
        message: `Previous server run (pid ${prev.pid}, v${prev.version}) ended without graceful shutdown (possible OOM or crash).`,
        detail: { previousPid: prev.pid, previousStartedAt: prev.startedAt, previousVersion: prev.version },
        cooldownMs: 0,
      });
    }
    this.logger.write("info", "health", `System health monitor started (v${this.deps.version}, pid ${process.pid})`);

    void this.sampleOnce();
    void this.scanStorage();

    this.sampleTimer = setInterval(() => { void this.sampleOnce(); }, SAMPLE_INTERVAL_MS);
    this.sampleTimer.unref?.();
    this.storageTimer = setInterval(() => { void this.scanStorage(); }, STORAGE_SCAN_INTERVAL_MS);
    this.storageTimer.unref?.();
  }

  stop(clean = true): void {
    if (this.sampleTimer) { clearInterval(this.sampleTimer); this.sampleTimer = undefined; }
    if (this.storageTimer) { clearInterval(this.storageTimer); this.storageTimer = undefined; }
    if (this.started) {
      this.started = false;
      try { this.elMonitor.disable(); } catch { /* ignore */ }
      if (clean) this.store.markCleanShutdown(this.startedAt, this.deps.version);
      this.logger.uninstallConsoleTap();
    }
  }

  private pruneWindow(times: number[], now: number): number[] {
    const cutoff = now - DAY_MS;
    while (times.length && times[0]! < cutoff) times.shift();
    return times;
  }

  private observeLog(entry: HealthLogEntry): void {
    if (entry.level === "info") return;
    const now = entry.at;
    const mod = entry.module;
    const lower = entry.message.toLowerCase();

    if (mod === "cloud" && entry.level === "error") {
      this.cloudErrorTimes.push(now);
      this.pruneWindow(this.cloudErrorTimes, now);
      this.store.recordEvent({
        level: "warn",
        kind: "cloud_sync_error",
        module: "cloud",
        message: entry.message,
        cooldownMs: 5 * 60_000,
      });
      return;
    }

    if (mod === "api" && entry.level === "error") {
      this.apiErrorTimes.push(now);
      this.pruneWindow(this.apiErrorTimes, now);
      this.store.recordEvent({
        level: "warn",
        kind: "api_error",
        module: "api",
        message: entry.message,
        cooldownMs: 5 * 60_000,
      });
      return;
    }

    if (
      mod === "agent-cache" || mod === "device" || mod === "update" ||
      lower.includes("timeout") || lower.includes("econnrefused") || lower.includes("fetch failed")
    ) {
      this.networkErrorTimes.push(now);
      this.pruneWindow(this.networkErrorTimes, now);
      if (entry.level === "error") {
        this.store.recordEvent({
          level: "warn",
          kind: "network_error",
          module: mod,
          message: entry.message,
          cooldownMs: 5 * 60_000,
        });
      }
    }
  }

  private readEventLoopDelay(reset: boolean): { p50: number; p95: number; max: number } {
    const p50 = nsToMs(this.elMonitor.percentile(50));
    const p95 = nsToMs(this.elMonitor.percentile(95));
    const max = nsToMs(this.elMonitor.max);
    if (reset) this.elMonitor.reset();
    return { p50, p95, max };
  }

  async sampleOnce(): Promise<HealthSample> {
    const { memory, processes } = await collectMemoryAndProcesses(this.startedAt, this.deps.processHints());
    const el = this.readEventLoopDelay(true);
    const sample: HealthSample = {
      at: Date.now(),
      hostUsedBytes: memory.hostUsedBytes,
      hostAvailableBytes: memory.hostAvailableBytes,
      swapUsedBytes: memory.swapUsedBytes,
      serverRssBytes: memory.serverRssBytes,
      serverHeapUsedBytes: memory.serverHeapUsedBytes,
      cliRssBytes: memory.cliRssBytes,
      childrenRssBytes: memory.childrenRssBytes,
      eventLoopP95Ms: el.p95,
      eventLoopMaxMs: el.max,
    };
    this.store.appendSample(sample);

    // Evaluate bottleneck thresholds with cooldown throttling.
    const availPct = memory.hostTotalBytes > 0 ? (memory.hostAvailableBytes / memory.hostTotalBytes) * 100 : 100;
    if (availPct < 8) {
      this.store.recordEvent({
        level: "critical",
        kind: "memory_high",
        module: "memory",
        message: `Host available memory critically low (${formatMb(memory.hostAvailableBytes)} MB free, ${memory.hostUsedPercent}% used).`,
        detail: { availableMb: formatMb(memory.hostAvailableBytes), usedPercent: memory.hostUsedPercent },
      });
    } else if (availPct < 15) {
      this.store.recordEvent({
        level: "warn",
        kind: "memory_high",
        module: "memory",
        message: `Host available memory low (${formatMb(memory.hostAvailableBytes)} MB free, ${memory.hostUsedPercent}% used).`,
        detail: { availableMb: formatMb(memory.hostAvailableBytes), usedPercent: memory.hostUsedPercent },
      });
    }

    if (memory.swapUsedBytes > 768 * MB) {
      this.store.recordEvent({
        level: "critical",
        kind: "swap_high",
        module: "memory",
        message: `Heavy swap usage detected (${formatMb(memory.swapUsedBytes)} MB).`,
        detail: { swapUsedMb: formatMb(memory.swapUsedBytes) },
      });
    } else if (memory.swapUsedBytes > 256 * MB) {
      this.store.recordEvent({
        level: "warn",
        kind: "swap_high",
        module: "memory",
        message: `Elevated swap usage (${formatMb(memory.swapUsedBytes)} MB).`,
        detail: { swapUsedMb: formatMb(memory.swapUsedBytes) },
      });
    }

    if (memory.serverRssBytes > 800 * MB) {
      this.store.recordEvent({
        level: "critical",
        kind: "process_rss_high",
        module: "server",
        message: `Jarvy server RSS exceeded 800 MB (${formatMb(memory.serverRssBytes)} MB).`,
        detail: { rssMb: formatMb(memory.serverRssBytes), heapMb: formatMb(memory.serverHeapUsedBytes) },
        cooldownKey: "process_rss_high:server",
      });
    } else if (memory.serverRssBytes > 512 * MB) {
      this.store.recordEvent({
        level: "warn",
        kind: "process_rss_high",
        module: "server",
        message: `Jarvy server RSS elevated (${formatMb(memory.serverRssBytes)} MB).`,
        detail: { rssMb: formatMb(memory.serverRssBytes), heapMb: formatMb(memory.serverHeapUsedBytes) },
        cooldownKey: "process_rss_high:server",
      });
    }

    for (const proc of processes) {
      if (proc.kind !== "server" && proc.rssBytes > 400 * MB) {
        this.store.recordEvent({
          level: "warn",
          kind: "process_rss_high",
          module: proc.kind,
          message: `Subprocess ${proc.label} (pid ${proc.pid}) RSS elevated (${formatMb(proc.rssBytes)} MB).`,
          detail: { pid: proc.pid, rssMb: formatMb(proc.rssBytes) },
          cooldownKey: `process_rss_high:${proc.pid}`,
        });
      }
    }

    if (el.max > 3_000) {
      this.store.recordEvent({
        level: "critical",
        kind: "event_loop_lag",
        module: "runtime",
        message: `Severe event loop stall detected (max ${el.max} ms, p95 ${el.p95} ms).`,
        detail: { maxMs: el.max, p95Ms: el.p95 },
      });
    } else if (el.max > 1_000) {
      this.store.recordEvent({
        level: "warn",
        kind: "event_loop_lag",
        module: "runtime",
        message: `Event loop stall detected (max ${el.max} ms, p95 ${el.p95} ms).`,
        detail: { maxMs: el.max, p95Ms: el.p95 },
      });
    }

    return sample;
  }

  async scanStorage(): Promise<HealthStorageBreakdown> {
    if (this.storageScanInFlight) return this.storageScanInFlight;
    this.storageScanInFlight = scanHealthStorage(this.deps.dataDir, this.deps.botNames())
      .then(result => {
        this.storageCache = result;
        if (result.diskUsedPercent !== null) {
          if (result.diskUsedPercent >= 92) {
            this.store.recordEvent({
              level: "critical",
              kind: "disk_high",
              module: "storage",
              message: `Disk usage critically high (${result.diskUsedPercent}% used).`,
              detail: { usedPercent: result.diskUsedPercent },
              cooldownMs: 30 * 60_000,
            });
          } else if (result.diskUsedPercent >= 85) {
            this.store.recordEvent({
              level: "warn",
              kind: "disk_high",
              module: "storage",
              message: `Disk usage high (${result.diskUsedPercent}% used).`,
              detail: { usedPercent: result.diskUsedPercent },
              cooldownMs: 30 * 60_000,
            });
          }
        }
        return result;
      })
      .finally(() => { this.storageScanInFlight = null; });
    return this.storageScanInFlight;
  }

  private computeLevel(
    memory: HealthOverview["memory"],
    storage: HealthStorageBreakdown | null,
    runtime: HealthRuntimeMetrics,
    events: readonly { at: number; level: Exclude<HealthLevel, "ok"> }[],
  ): HealthLevel {
    const availPct = memory.hostTotalBytes > 0 ? (memory.hostAvailableBytes / memory.hostTotalBytes) * 100 : 100;
    const recentCutoff = Date.now() - 30 * 60_000;
    const hasRecentCritical = events.some(e => e.at >= recentCutoff && e.level === "critical");
    if (
      availPct < 8 ||
      memory.swapUsedBytes > 768 * MB ||
      memory.serverRssBytes > 800 * MB ||
      (storage?.diskUsedPercent !== null && storage?.diskUsedPercent !== undefined && storage.diskUsedPercent >= 92) ||
      runtime.eventLoopMaxMs > 3_000 ||
      hasRecentCritical
    ) {
      return "critical";
    }
    if (
      availPct < 15 ||
      memory.swapUsedBytes > 256 * MB ||
      memory.serverRssBytes > 512 * MB ||
      (storage?.diskUsedPercent !== null && storage?.diskUsedPercent !== undefined && storage.diskUsedPercent >= 85) ||
      runtime.eventLoopMaxMs > 1_000 ||
      Boolean(runtime.cloudLastError)
    ) {
      return "warn";
    }
    return "ok";
  }

  async overview(): Promise<HealthOverview> {
    const now = Date.now();
    const [{ memory, processes, loadAvg1m, cpuCount }, storage] = await Promise.all([
      collectMemoryAndProcesses(this.startedAt, this.deps.processHints()),
      this.storageCache ? Promise.resolve(this.storageCache) : this.scanStorage(),
    ]);
    const el = this.readEventLoopDelay(false);
    const cloud = this.deps.cloudStatus();
    const runtime: HealthRuntimeMetrics = {
      eventLoopP50Ms: el.p50,
      eventLoopP95Ms: el.p95,
      eventLoopMaxMs: el.max,
      loadAvg1m,
      cpuCount,
      activeBots: this.deps.activeBots(),
      connectedDevices: this.deps.connectedDevices(),
      cloudEnabled: cloud.enabled,
      cloudLastSyncedAt: cloud.lastSyncedAt ?? null,
      cloudLastError: cloud.lastError ?? null,
      cloudErrors24h: this.pruneWindow(this.cloudErrorTimes, now).length,
      networkErrors24h: this.pruneWindow(this.networkErrorTimes, now).length,
      apiErrors24h: this.pruneWindow(this.apiErrorTimes, now).length,
    };
    const events = this.store.getEvents(60);
    const level = this.computeLevel(memory, storage, runtime, events);
    return {
      generatedAt: now,
      level,
      startedAt: this.startedAt,
      uptimeSeconds: Math.max(0, Math.floor((now - this.startedAt) / 1000)),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      memory,
      processes,
      samples: this.store.getSamples(),
      storage,
      runtime,
      events,
    };
  }

  logs(query: LogQuery): HealthLogsResponse {
    return this.logger.query(query);
  }

  async diagnosticSnapshot(): Promise<HealthDiagnosticSnapshot> {
    return {
      exportedAt: Date.now(),
      overview: await this.overview(),
      recentErrors: this.logger.recentErrors(50),
    };
  }
}

export type { HealthLogLevel, LogQuery };
