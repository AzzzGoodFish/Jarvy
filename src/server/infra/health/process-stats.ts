import { readdir, readFile } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import type { HealthMemorySnapshot, HealthProcessInfo } from "../../../contract/health.js";

export interface ProcessHint {
  readonly pid: number;
  readonly kind: "cli" | "relay" | "other";
  readonly label: string;
  readonly startedAt?: number;
}

export interface HostMemoryReading {
  readonly totalBytes: number;
  readonly availableBytes: number;
  readonly usedBytes: number;
  readonly swapTotalBytes: number;
  readonly swapUsedBytes: number;
}

/** Reads Linux `/proc/meminfo` for accurate `MemAvailable` and swap accounting, falling back to `node:os`. */
export async function readHostMemory(): Promise<HostMemoryReading> {
  if (process.platform === "linux") {
    try {
      const text = await readFile("/proc/meminfo", "utf8");
      const map = new Map<string, number>();
      for (const line of text.split("\n")) {
        const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line);
        if (match) map.set(match[1]!, Number(match[2]) * 1024);
      }
      const totalBytes = map.get("MemTotal") ?? totalmem();
      const availableBytes = map.get("MemAvailable") ?? map.get("MemFree") ?? freemem();
      const swapTotalBytes = map.get("SwapTotal") ?? 0;
      const swapFreeBytes = map.get("SwapFree") ?? swapTotalBytes;
      return {
        totalBytes,
        availableBytes,
        usedBytes: Math.max(0, totalBytes - availableBytes),
        swapTotalBytes,
        swapUsedBytes: Math.max(0, swapTotalBytes - swapFreeBytes),
      };
    } catch { /* fall through to node:os */ }
  }
  const totalBytes = totalmem();
  const availableBytes = freemem();
  return {
    totalBytes,
    availableBytes,
    usedBytes: Math.max(0, totalBytes - availableBytes),
    swapTotalBytes: 0,
    swapUsedBytes: 0,
  };
}

interface ProcEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
  readonly rssBytes: number;
  readonly cmdline: string;
}

function classifyChild(entry: ProcEntry, hint?: ProcessHint): { kind: HealthProcessInfo["kind"]; label: string } {
  if (hint) return { kind: hint.kind, label: hint.label };
  const comm = entry.comm.toLowerCase();
  const cmd = entry.cmdline.toLowerCase();
  if (comm === "agy" || comm === "claude" || comm === "codex" || comm === "gemini") {
    return { kind: "cli", label: `CLI (${entry.comm})` };
  }
  if (cmd.includes("relay.sock")) {
    return { kind: "relay", label: "Device relay" };
  }
  if (comm.includes("pi-env") || cmd.includes("pi-env")) {
    return { kind: "other", label: "pi-env" };
  }
  return { kind: "other", label: entry.comm || "subprocess" };
}

/** Collects descendant child processes of the Jarvy server on Linux via `/proc` (zero subprocess spawns). */
async function collectLinuxChildren(rootPid: number): Promise<ProcEntry[]> {
  if (process.platform !== "linux") return [];
  let names: string[];
  try {
    names = await readdir("/proc");
  } catch {
    return [];
  }
  const pids = names.filter(n => /^\d+$/.test(n)).map(Number);
  const all = new Map<number, { ppid: number; comm: string; rssBytes: number }>();

  await Promise.all(pids.map(async pid => {
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      let ppid = 0, rssKb = 0, comm = "";
      for (const line of status.split("\n")) {
        if (line.startsWith("Name:")) comm = line.slice(5).trim();
        else if (line.startsWith("PPid:")) ppid = Number(line.slice(5).trim()) || 0;
        else if (line.startsWith("VmRSS:")) rssKb = Number(line.slice(6).trim().split(/\s+/)[0]) || 0;
      }
      all.set(pid, { ppid, comm, rssBytes: rssKb * 1024 });
    } catch { /* process exited mid-scan */ }
  }));

  const descendants = new Set<number>();
  const queue = [rootPid];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const [pid, info] of all) {
      if (info.ppid === parent && pid !== rootPid && !descendants.has(pid)) {
        descendants.add(pid);
        queue.push(pid);
      }
    }
  }

  const out: ProcEntry[] = [];
  for (const pid of descendants) {
    const info = all.get(pid);
    if (!info) continue;
    let cmdline = "";
    try {
      const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
      // Keep only short command/script marker for classification; never emit raw arguments or tokens.
      cmdline = raw.replace(/\0+/g, " ").slice(0, 512);
    } catch { /* ignore */ }
    out.push({ pid, ppid: info.ppid, comm: info.comm, rssBytes: info.rssBytes, cmdline });
  }
  return out;
}

export async function collectMemoryAndProcesses(
  startedAt: number,
  hints: readonly ProcessHint[],
): Promise<{ memory: HealthMemorySnapshot; processes: HealthProcessInfo[]; loadAvg1m: number; cpuCount: number }> {
  const [host, children] = await Promise.all([readHostMemory(), collectLinuxChildren(process.pid)]);
  const mem = process.memoryUsage();
  const hintMap = new Map(hints.map(h => [h.pid, h]));
  const now = Date.now();

  const serverProc: HealthProcessInfo = {
    pid: process.pid,
    kind: "server",
    label: "Jarvy server",
    command: "node",
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    externalBytes: mem.external,
    uptimeSeconds: Math.max(0, Math.floor((now - startedAt) / 1000)),
  };

  const childProcs: HealthProcessInfo[] = children.map(entry => {
    const hint = hintMap.get(entry.pid);
    const { kind, label } = classifyChild(entry, hint);
    return {
      pid: entry.pid,
      kind,
      label,
      command: entry.comm || "process",
      rssBytes: entry.rssBytes,
      ...(hint?.startedAt ? { uptimeSeconds: Math.max(0, Math.floor((now - hint.startedAt) / 1000)) } : {}),
    };
  });
  childProcs.sort((a, b) => b.rssBytes - a.rssBytes);

  let childrenRssBytes = 0, cliRssBytes = 0, relayRssBytes = 0;
  for (const proc of childProcs) {
    childrenRssBytes += proc.rssBytes;
    if (proc.kind === "cli") cliRssBytes += proc.rssBytes;
    else if (proc.kind === "relay") relayRssBytes += proc.rssBytes;
  }

  const hostUsedPercent = host.totalBytes > 0 ? Math.round((host.usedBytes / host.totalBytes) * 1000) / 10 : 0;
  const memory: HealthMemorySnapshot = {
    hostTotalBytes: host.totalBytes,
    hostAvailableBytes: host.availableBytes,
    hostUsedBytes: host.usedBytes,
    hostUsedPercent,
    swapTotalBytes: host.swapTotalBytes,
    swapUsedBytes: host.swapUsedBytes,
    serverRssBytes: mem.rss,
    serverHeapUsedBytes: mem.heapUsed,
    serverHeapTotalBytes: mem.heapTotal,
    serverExternalBytes: mem.external,
    childrenRssBytes,
    cliRssBytes,
    relayRssBytes,
  };

  return {
    memory,
    processes: [serverProc, ...childProcs.slice(0, 24)],
    loadAvg1m: Math.round((loadavg()[0] ?? 0) * 100) / 100,
    cpuCount: cpus().length || 1,
  };
}
