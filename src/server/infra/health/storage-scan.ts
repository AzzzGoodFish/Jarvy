import { lstat, readdir, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { HealthStorageBreakdown, HealthStorageItem } from "../../../contract/health.js";

const MAX_WALK_ENTRIES = 12_000;
const MAX_WALK_DEPTH = 8;

async function fileSize(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

async function dirSize(root: string, budget: { remaining: number }, depth = 0): Promise<number> {
  if (depth > MAX_WALK_DEPTH || budget.remaining <= 0) return 0;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    if (budget.remaining <= 0) break;
    budget.remaining--;
    const full = join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) {
      total += await fileSize(full);
    } else if (entry.isDirectory()) {
      total += await dirSize(full, budget, depth + 1);
    }
  }
  return total;
}

async function sqliteGroupSize(basePath: string): Promise<number> {
  const [main, wal, shm] = await Promise.all([
    fileSize(basePath),
    fileSize(`${basePath}-wal`),
    fileSize(`${basePath}-shm`),
  ]);
  return main + wal + shm;
}

/** Scans disk free space and categorizes `<dataDir>` storage into bottleneck-oriented buckets (A118). */
export async function scanHealthStorage(
  dataDir: string,
  botNames: ReadonlyMap<string, string>,
): Promise<HealthStorageBreakdown> {
  let diskTotalBytes: number | null = null;
  let diskAvailableBytes: number | null = null;
  let diskUsedPercent: number | null = null;
  try {
    const fsStats = await statfs(dataDir);
    const blockSize = Number(fsStats.bsize) || 4096;
    const total = Number(fsStats.blocks) * blockSize;
    const avail = Number(fsStats.bavail) * blockSize;
    if (total > 0) {
      diskTotalBytes = total;
      diskAvailableBytes = avail;
      diskUsedPercent = Math.round(((total - avail) / total) * 1000) / 10;
    }
  } catch { /* statfs unavailable */ }

  const items: HealthStorageItem[] = [];
  const budget = { remaining: MAX_WALK_ENTRIES };

  const mainDbBytes = await sqliteGroupSize(join(dataDir, "jarvy.db"));
  if (mainDbBytes > 0) {
    items.push({ key: "jarvy.db", label: "jarvy.db", kind: "db", bytes: mainDbBytes });
  }

  const topDirs: readonly { dir: string; label: string; kind: HealthStorageItem["kind"] }[] = [
    { dir: "attachments", label: "attachments/", kind: "attachments" },
    { dir: "agent-cache", label: "agent-cache/", kind: "agent_cache" },
    { dir: "logs", label: "logs/", kind: "logs" },
    { dir: "health", label: "health/", kind: "logs" },
    { dir: "temp", label: "temp/", kind: "temp" },
  ];
  for (const spec of topDirs) {
    const bytes = await dirSize(join(dataDir, spec.dir), budget);
    if (bytes > 0) items.push({ key: spec.dir, label: spec.label, kind: spec.kind, bytes });
  }

  // Categorize per-Bot history DBs and remaining workspace/agent artifacts under `<dataDir>/bots/*`.
  let botWorkspaceTotal = 0;
  let botTempTotal = 0;
  try {
    const botDirs = await readdir(join(dataDir, "bots"), { withFileTypes: true });
    for (const entry of botDirs) {
      if (!entry.isDirectory()) continue;
      const botDir = join(dataDir, "bots", entry.name);
      const name = botNames.get(entry.name) ?? entry.name.slice(0, 8);
      const historyBytes = await sqliteGroupSize(join(botDir, "history.db"));
      if (historyBytes > 0) {
        items.push({
          key: `bot-history:${entry.name}`,
          label: `${name} history.db`,
          kind: "bot_history",
          bytes: historyBytes,
        });
      }
      const wsTempBytes = await dirSize(join(botDir, "workspace", "temp"), budget);
      botTempTotal += wsTempBytes;
      const wsTotal = await dirSize(join(botDir, "workspace"), budget);
      botWorkspaceTotal += Math.max(0, wsTotal - wsTempBytes);
      const agentBytes = await dirSize(join(botDir, "agent"), budget);
      botWorkspaceTotal += agentBytes;
    }
  } catch { /* no bots directory yet */ }

  if (botWorkspaceTotal > 0) {
    items.push({ key: "bot-workspaces", label: "Bot workspaces & agent data", kind: "workspace", bytes: botWorkspaceTotal });
  }
  if (botTempTotal > 0) {
    items.push({ key: "bot-temp", label: "Bot workspace temp/", kind: "temp", bytes: botTempTotal });
  }

  // Include legacy jarvy.log if present.
  const legacyLogBytes = await fileSize(join(dataDir, "jarvy.log"));
  if (legacyLogBytes > 0) {
    items.push({ key: "jarvy.log", label: "jarvy.log", kind: "logs", bytes: legacyLogBytes });
  }

  items.sort((a, b) => b.bytes - a.bytes);
  const dataDirBytes = items.reduce((acc, item) => acc + item.bytes, 0);

  return {
    scannedAt: Date.now(),
    diskTotalBytes,
    diskAvailableBytes,
    diskUsedPercent,
    dataDirBytes,
    items: items.slice(0, 14),
  };
}
