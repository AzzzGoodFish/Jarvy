import { useCallback, useEffect, useState } from "react";
import { CheckIcon, CopyIcon, RefreshCwIcon } from "lucide-react";
import type { HealthLogEntry, HealthLogLevel, HealthOverview, HealthProcessInfo } from "../contract/health";
import { api } from "./api";
import { errorText } from "./errors";
import { t } from "./i18n";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { MemoryChart } from "./health/MemoryChart";
import "./styles/environment.css";
import "./styles/health.css";

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

function fmtUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtDateTime(ms: number): string {
  return new Date(ms).toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function processKindLabel(kind: HealthProcessInfo["kind"]): string {
  if (kind === "server") return t("health.kindServer");
  if (kind === "cli") return t("health.kindCli");
  if (kind === "relay") return t("health.kindRelay");
  return t("health.kindOther");
}

function statusLabel(level: HealthOverview["level"]): string {
  if (level === "critical") return t("health.statusCritical");
  if (level === "warn") return t("health.statusWarn");
  return t("health.statusOk");
}

/** Settings → System Health (A118): host & subprocess memory attribution, 24h pre-mortem trend,
 * storage breakdown, runtime bottleneck counters, anomalies, and filterable server logs. */
export function HealthSettings() {
  const [overview, setOverview] = useState<HealthOverview | null>(null);
  const [logs, setLogs] = useState<HealthLogEntry[]>([]);
  const [modules, setModules] = useState<string[]>([]);
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [levelFilter, setLevelFilter] = useState<HealthLogLevel | "all">("all");
  const [moduleFilter, setModuleFilter] = useState("");
  const [search, setSearch] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      setOverview(await api.healthOverview());
      setError(null);
    } catch (reason) {
      setError(errorText(reason));
    }
  }, []);

  const loadLogs = useCallback(async (append = false, before?: number) => {
    try {
      const res = await api.healthLogs({
        ...(levelFilter !== "all" ? { level: levelFilter } : {}),
        ...(moduleFilter ? { module: moduleFilter } : {}),
        ...(search.trim() ? { q: search.trim() } : {}),
        limit: 60,
        ...(before !== undefined ? { before } : {}),
      });
      setLogs(prev => append ? [...prev, ...res.entries] : [...res.entries]);
      setModules([...res.modules]);
      setHasMoreLogs(res.hasMore);
      setNextBefore(res.nextBefore);
    } catch (reason) {
      setError(errorText(reason));
    }
  }, [levelFilter, moduleFilter, search]);

  useEffect(() => {
    void loadOverview();
    const timer = window.setInterval(() => void loadOverview(), 15_000);
    return () => window.clearInterval(timer);
  }, [loadOverview]);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadLogs(false), 120);
    return () => window.clearTimeout(timer);
  }, [loadLogs]);

  const refreshAll = async () => {
    setRefreshing(true);
    try {
      await Promise.all([loadOverview(), loadLogs(false)]);
    } finally {
      setRefreshing(false);
    }
  };

  const rescanStorage = async () => {
    setScanning(true);
    try {
      const storage = await api.healthScanStorage();
      setOverview(prev => prev ? { ...prev, storage } : prev);
      setError(null);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setScanning(false);
    }
  };

  const copyDiagnostics = async () => {
    try {
      const snapshot = await api.healthDiagnostics();
      await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch (reason) {
      setError(errorText(reason));
    }
  };

  const mem = overview?.memory;
  const storage = overview?.storage;
  const runtime = overview?.runtime;
  const swapPct = mem && mem.swapTotalBytes > 0 ? Math.min(100, (mem.swapUsedBytes / mem.swapTotalBytes) * 100) : 0;
  const maxStorageItem = storage?.items[0]?.bytes ?? 1;

  return <div className="jv-page jv-health-page">
    <header className="jv-page-header jv-health-header">
      <div className="jv-health-title-row">
        <h2>{t("health.title")}</h2>
        {overview && <span className="jv-health-badge" data-level={overview.level}>{statusLabel(overview.level)}</span>}
        {overview && <span className="jv-health-meta">{t("health.uptime", { time: fmtUptime(overview.uptimeSeconds) })}</span>}
      </div>
      <div className="jv-health-actions">
        <Button type="button" variant="outline" size="sm" onClick={() => void copyDiagnostics()}>
          {copied ? <CheckIcon aria-hidden="true"/> : <CopyIcon aria-hidden="true"/>}
          {t(copied ? "health.copied" : "health.copyDiagnostics")}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={() => void refreshAll()}>
          <RefreshCwIcon className={refreshing ? "jv-spin" : undefined} aria-hidden="true"/>
          {t(refreshing ? "health.refreshing" : "health.refresh")}
        </Button>
      </div>
    </header>

    {error && <p className="jv-note-error" role="alert">{error}</p>}

    {overview && mem && <section className="jv-section" aria-labelledby="health-memory">
      <h3 id="health-memory" className="jv-section-title">{t("health.memorySection")}</h3>
      <div className="jv-health-cards">
        <div className="jv-health-card">
          <div className="jv-health-card-top">
            <span>{t("health.hostMemory")}</span>
            <code>{fmtBytes(mem.hostUsedBytes)} / {fmtBytes(mem.hostTotalBytes)} ({mem.hostUsedPercent}%)</code>
          </div>
          <div className="jv-health-bar">
            <span className="jv-health-bar-fill" data-level={mem.hostUsedPercent >= 92 ? "critical" : mem.hostUsedPercent >= 85 ? "warn" : "ok"} style={{ width: `${Math.min(100, mem.hostUsedPercent)}%` }}/>
          </div>
        </div>
        <div className="jv-health-card">
          <div className="jv-health-card-top">
            <span>{t("health.serverProcess")}</span>
            <code>{fmtBytes(mem.serverRssBytes)}</code>
          </div>
          <div className="jv-health-card-sub">
            <span>{t("health.serverHeap", { used: fmtBytes(mem.serverHeapUsedBytes) })}</span>
            <span>{t("health.cliSubprocesses")}: {fmtBytes(mem.cliRssBytes)}</span>
          </div>
        </div>
        {mem.swapTotalBytes > 0 && <div className="jv-health-card">
          <div className="jv-health-card-top">
            <span>{t("health.swap")}</span>
            <code>{fmtBytes(mem.swapUsedBytes)} / {fmtBytes(mem.swapTotalBytes)}</code>
          </div>
          <div className="jv-health-bar">
            <span className="jv-health-bar-fill" data-level={mem.swapUsedBytes > 768 * 1024 * 1024 ? "critical" : mem.swapUsedBytes > 256 * 1024 * 1024 ? "warn" : "ok"} style={{ width: `${swapPct}%` }}/>
          </div>
        </div>}
      </div>

      <MemoryChart samples={overview.samples} hostTotalBytes={mem.hostTotalBytes}/>

      <div className="jv-list jv-health-proc-list">
        {overview.processes.map(proc => <div key={proc.pid} className="jv-list-row jv-static-row jv-health-proc-row">
          <span className="jv-health-proc-name">
            <span className="jv-health-kind" data-kind={proc.kind}>{processKindLabel(proc.kind)}</span>
            <strong>{proc.label}</strong>
            <span className="jv-health-meta">{t("health.processPid", { pid: proc.pid })}</span>
          </span>
          <span className="jv-health-proc-rss">
            <code>{fmtBytes(proc.rssBytes)}</code>
            {proc.uptimeSeconds !== undefined && <span className="jv-health-meta">{fmtUptime(proc.uptimeSeconds)}</span>}
          </span>
        </div>)}
      </div>
    </section>}

    {overview && runtime && <section className="jv-section" aria-labelledby="health-storage">
      <div className="jv-health-section-head">
        <h3 id="health-storage" className="jv-section-title">{t("health.storageSection")}</h3>
        <Button type="button" variant="ghost" size="sm" disabled={scanning} onClick={() => void rescanStorage()}>
          <RefreshCwIcon className={scanning ? "jv-spin" : undefined} aria-hidden="true"/>
          {t(scanning ? "health.rescanning" : "health.rescan")}
        </Button>
      </div>
      <div className="jv-list">
        {storage && storage.diskTotalBytes !== null && storage.diskAvailableBytes !== null && storage.diskUsedPercent !== null && (
          <div className="jv-list-row jv-static-row jv-health-disk-row">
            <div className="jv-health-card-top">
              <span>{t("health.diskUsage")}</span>
              <code>{fmtBytes(storage.diskTotalBytes - storage.diskAvailableBytes)} / {fmtBytes(storage.diskTotalBytes)} ({storage.diskUsedPercent}%)</code>
            </div>
            <div className="jv-health-bar">
              <span className="jv-health-bar-fill" data-level={storage.diskUsedPercent >= 92 ? "critical" : storage.diskUsedPercent >= 85 ? "warn" : "ok"} style={{ width: `${Math.min(100, storage.diskUsedPercent)}%` }}/>
            </div>
          </div>
        )}
        <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("health.dataDir")}</span>
          <code>{storage ? fmtBytes(storage.dataDirBytes) : "—"}</code>
        </div>
        <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("health.eventLoop")}</span>
          <code>{t("health.eventLoopValue", { p95: runtime.eventLoopP95Ms, max: runtime.eventLoopMaxMs })}</code>
        </div>
        <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("health.loadAvg")}</span>
          <code>{t("health.loadAvgValue", { load: runtime.loadAvg1m, cores: runtime.cpuCount })}</code>
        </div>
        <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("health.activeWork")}</span>
          <span>{t("health.activeWorkValue", { bots: runtime.activeBots, devices: runtime.connectedDevices })}</span>
        </div>
        <div className="jv-list-row jv-static-row jv-env-fact">
          <span>{t("health.errors24h")}</span>
          <code>{t("health.errors24hValue", { cloud: runtime.cloudErrors24h, network: runtime.networkErrors24h, api: runtime.apiErrors24h })}</code>
        </div>
      </div>

      {storage && storage.items.length > 0 && <div className="jv-list jv-health-storage-items">
        {storage.items.map(item => <div key={item.key} className="jv-list-row jv-static-row jv-health-storage-row">
          <span className="jv-health-storage-label">{item.label}</span>
          <span className="jv-health-storage-bar-wrap">
            <span className="jv-health-storage-bar" style={{ width: `${Math.max(2, Math.round((item.bytes / maxStorageItem) * 100))}%` }}/>
          </span>
          <code>{fmtBytes(item.bytes)}</code>
        </div>)}
      </div>}
    </section>}

    {overview && <section className="jv-section" aria-labelledby="health-events">
      <h3 id="health-events" className="jv-section-title">{t("health.eventsSection")}</h3>
      <div className="jv-list">
        {overview.events.length === 0 ? (
          <div className="jv-list-row jv-static-row jv-health-empty">{t("health.eventsEmpty")}</div>
        ) : overview.events.slice(0, 20).map(ev => (
          <div key={ev.id} className="jv-list-row jv-static-row jv-health-event-row">
            <div className="jv-health-event-top">
              <span className="jv-health-badge" data-level={ev.level}>{ev.module}</span>
              <span className="jv-health-meta">{fmtDateTime(ev.at)}</span>
            </div>
            <p className="jv-health-event-msg">{ev.message}</p>
          </div>
        ))}
      </div>
    </section>}

    <section className="jv-section" aria-labelledby="health-logs">
      <h3 id="health-logs" className="jv-section-title">{t("health.logsSection")}</h3>
      <div className="jv-health-log-controls">
        <div className="jv-health-level-group" role="group" aria-label={t("health.logsSection")}>
          {(["all", "error", "warn", "info"] as const).map(lv => (
            <button
              key={lv}
              type="button"
              className="jv-health-level-btn"
              data-active={levelFilter === lv || undefined}
              onClick={() => setLevelFilter(lv)}
            >
              {t(lv === "all" ? "health.logsAll" : lv === "error" ? "health.logsError" : lv === "warn" ? "health.logsWarn" : "health.logsInfo")}
            </button>
          ))}
        </div>
        <select
          className="jv-health-select"
          value={moduleFilter}
          onChange={event => setModuleFilter(event.target.value)}
          aria-label={t("health.logsAllModules")}
        >
          <option value="">{t("health.logsAllModules")}</option>
          {modules.map(mod => <option key={mod} value={mod}>{mod}</option>)}
        </select>
        <Input
          className="jv-health-search"
          value={search}
          onChange={event => setSearch(event.target.value)}
          placeholder={t("health.logsSearch")}
        />
      </div>

      <div className="jv-health-log-list">
        {logs.length === 0 ? (
          <div className="jv-health-empty">{t("health.logsEmpty")}</div>
        ) : logs.map(entry => (
          <div key={entry.id} className="jv-health-log-row" data-level={entry.level}>
            <span className="jv-health-log-time">{fmtTime(entry.at)}</span>
            <span className="jv-health-log-level" data-level={entry.level}>{entry.level.toUpperCase()}</span>
            <span className="jv-health-log-mod">{entry.module}</span>
            <span className="jv-health-log-msg">{entry.message}</span>
          </div>
        ))}
      </div>

      {hasMoreLogs && nextBefore !== null && <div className="jv-health-more">
        <Button type="button" variant="outline" size="sm" onClick={() => void loadLogs(true, nextBefore)}>
          {t("health.logsLoadMore")}
        </Button>
      </div>}
    </section>
  </div>;
}
