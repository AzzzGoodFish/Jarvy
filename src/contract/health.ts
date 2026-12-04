/** Shared HTTP contract for Settings → System Health (A118). */

export type HealthLevel = "ok" | "warn" | "critical";
export type HealthLogLevel = "info" | "warn" | "error";

export interface HealthProcessInfo {
  readonly pid: number;
  readonly kind: "server" | "cli" | "relay" | "other";
  readonly label: string;
  readonly command: string;
  readonly rssBytes: number;
  readonly heapUsedBytes?: number;
  readonly externalBytes?: number;
  readonly uptimeSeconds?: number;
}

export interface HealthMemorySnapshot {
  readonly hostTotalBytes: number;
  readonly hostAvailableBytes: number;
  readonly hostUsedBytes: number;
  readonly hostUsedPercent: number;
  readonly swapTotalBytes: number;
  readonly swapUsedBytes: number;
  readonly serverRssBytes: number;
  readonly serverHeapUsedBytes: number;
  readonly serverHeapTotalBytes: number;
  readonly serverExternalBytes: number;
  readonly childrenRssBytes: number;
  readonly cliRssBytes: number;
  readonly relayRssBytes: number;
}

export interface HealthSample {
  readonly at: number;
  readonly hostUsedBytes: number;
  readonly hostAvailableBytes: number;
  readonly swapUsedBytes: number;
  readonly serverRssBytes: number;
  readonly serverHeapUsedBytes: number;
  readonly cliRssBytes: number;
  readonly childrenRssBytes: number;
  readonly eventLoopP95Ms: number;
  readonly eventLoopMaxMs: number;
}

export interface HealthStorageItem {
  readonly key: string;
  readonly label: string;
  readonly kind: "db" | "bot_history" | "attachments" | "agent_cache" | "temp" | "logs" | "workspace" | "other";
  readonly bytes: number;
}

export interface HealthStorageBreakdown {
  readonly scannedAt: number;
  readonly diskTotalBytes: number | null;
  readonly diskAvailableBytes: number | null;
  readonly diskUsedPercent: number | null;
  readonly dataDirBytes: number;
  readonly items: readonly HealthStorageItem[];
}

export type HealthEventKind =
  | "server_start"
  | "unclean_shutdown"
  | "memory_high"
  | "swap_high"
  | "process_rss_high"
  | "event_loop_lag"
  | "disk_high"
  | "cloud_sync_error"
  | "network_error"
  | "api_error";

export interface HealthEvent {
  readonly id: string;
  readonly at: number;
  readonly level: Exclude<HealthLevel, "ok">;
  readonly kind: HealthEventKind;
  readonly module: string;
  readonly message: string;
  readonly detail?: Record<string, string | number | boolean>;
}

export interface HealthLogEntry {
  readonly id: number;
  readonly at: number;
  readonly level: HealthLogLevel;
  readonly module: string;
  readonly message: string;
  readonly meta?: Record<string, string | number | boolean>;
}

export interface HealthRuntimeMetrics {
  readonly eventLoopP50Ms: number;
  readonly eventLoopP95Ms: number;
  readonly eventLoopMaxMs: number;
  readonly loadAvg1m: number;
  readonly cpuCount: number;
  readonly activeBots: number;
  readonly connectedDevices: number;
  readonly cloudEnabled: boolean;
  readonly cloudLastSyncedAt: number | null;
  readonly cloudLastError: string | null;
  readonly cloudErrors24h: number;
  readonly networkErrors24h: number;
  readonly apiErrors24h: number;
}

export interface HealthOverview {
  readonly generatedAt: number;
  readonly level: HealthLevel;
  readonly startedAt: number;
  readonly uptimeSeconds: number;
  readonly nodeVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly memory: HealthMemorySnapshot;
  readonly processes: readonly HealthProcessInfo[];
  readonly samples: readonly HealthSample[];
  readonly storage: HealthStorageBreakdown | null;
  readonly runtime: HealthRuntimeMetrics;
  readonly events: readonly HealthEvent[];
}

export interface HealthLogsResponse {
  readonly entries: readonly HealthLogEntry[];
  readonly modules: readonly string[];
  readonly hasMore: boolean;
  readonly nextBefore: number | null;
}

export interface HealthDiagnosticSnapshot {
  readonly exportedAt: number;
  readonly overview: HealthOverview;
  readonly recentErrors: readonly HealthLogEntry[];
}
