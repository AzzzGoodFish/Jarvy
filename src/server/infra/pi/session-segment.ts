import { once } from "node:events";
import { closeSync, createReadStream, createWriteStream, existsSync, openSync, readSync } from "node:fs";
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";

/** Pre-open self-healing threshold: an active Pi JSONL file at or above this size is scanned in streaming mode
 * and rotated onto a fresh segment before `SessionManager.open()` ever reads it into V8 heap. */
export const SESSION_SEGMENT_THRESHOLD_BYTES = 4 * 1024 * 1024;

interface SessionHeaderMeta {
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
}

interface EntryMeta {
  lineNo: number;
  id: string;
  parentId: string | null;
  type: string;
  firstKeptEntryId?: string | null;
}

export interface SegmentRotationResult {
  rotated: boolean;
  nextFile: string;
  archiveFile?: string;
  beforeBytes: number;
  afterBytes: number;
  droppedEntries: number;
  keptEntries: number;
}

/** Reads only the first newline-delimited line of a session file using bounded chunks so header validation
 * never pulls a multi-hundred-megabyte JSONL file into memory. */
export function readFirstLineSync(filePath: string, maxBytes = 1024 * 1024): string {
  const fd = openSync(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const parts: Buffer[] = [];
    let total = 0;
    while (total < maxBytes) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, maxBytes - total), null);
      if (n <= 0) break;
      const slice = chunk.subarray(0, n);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        parts.push(Buffer.from(slice.subarray(0, nl)));
        break;
      }
      parts.push(Buffer.from(slice));
      total += n;
    }
    return Buffer.concat(parts).toString("utf8").replace(/\r$/, "");
  } finally {
    closeSync(fd);
  }
}

function uniqueJsonlPath(dir: string, preferredBase: string, avoid?: string): string {
  const stem = preferredBase.endsWith(".jsonl") ? preferredBase.slice(0, -6) : preferredBase;
  for (let i = 0; i < 1000; i++) {
    const name = i === 0 ? `${stem}.jsonl` : `${stem}-${i + 1}.jsonl`;
    const candidate = join(dir, name);
    if (candidate !== avoid && !existsSync(candidate)) return candidate;
  }
  return join(dir, `${stem}-${Date.now()}.jsonl`);
}

/** Pass 1: streams a Pi JSONL session file line-by-line and extracts only compact tree metadata (no message bodies). */
async function scanSessionMetadata(sessionFile: string): Promise<{
  header: SessionHeaderMeta | null;
  entries: EntryMeta[];
}> {
  const input = createReadStream(sessionFile, { encoding: "utf8", highWaterMark: 256 * 1024 });
  const rl = createInterface({ input, crlfDelay: Infinity });
  let header: SessionHeaderMeta | null = null;
  const entries: EntryMeta[] = [];
  let lineNo = 0;
  try {
    for await (const raw of rl) {
      const currentLine = lineNo++;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      let parsed: Record<string, unknown>;
      try { parsed = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
      if (parsed.type === "session" && !header) {
        if (typeof parsed.id === "string" && typeof parsed.cwd === "string") {
          header = {
            version: typeof parsed.version === "number" ? parsed.version : 1,
            id: parsed.id,
            timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : new Date().toISOString(),
            cwd: parsed.cwd,
          };
        }
        continue;
      }
      if (typeof parsed.id !== "string" || typeof parsed.type !== "string") continue;
      entries.push({
        lineNo: currentLine,
        id: parsed.id,
        parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
        type: parsed.type,
        ...(parsed.type === "compaction"
          ? { firstKeptEntryId: typeof parsed.firstKeptEntryId === "string" ? parsed.firstKeptEntryId : null }
          : {}),
      });
    }
  } finally {
    rl.close();
    input.destroy();
  }
  return { header, entries };
}

/** Computes the exact post-compaction active entry set matching Pi's `buildContextEntries()` tree semantics. */
function selectActiveSegment(entries: readonly EntryMeta[]): {
  keptLineNos: Set<number>;
  rootLineNo: number;
  keptCount: number;
  droppedCount: number;
} | null {
  if (!entries.length) return null;
  const byId = new Map<string, EntryMeta>();
  for (const entry of entries) byId.set(entry.id, entry);

  const path: EntryMeta[] = [];
  const visited = new Set<string>();
  let cur: EntryMeta | undefined = entries[entries.length - 1];
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    path.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  path.reverse();

  let compactionIdx = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i]!.type === "compaction") { compactionIdx = i; break; }
  }
  if (compactionIdx < 0) return null;

  const comp = path[compactionIdx]!;
  let keptBefore: EntryMeta[] = [];
  if (comp.firstKeptEntryId) {
    const firstIdx = path.findIndex((entry, idx) => idx < compactionIdx && entry.id === comp.firstKeptEntryId);
    if (firstIdx >= 0) keptBefore = path.slice(firstIdx, compactionIdx);
  }
  const afterCompaction = path.slice(compactionIdx + 1);
  const active = [...keptBefore, comp, ...afterCompaction];
  const droppedCount = entries.length - active.length;
  if (droppedCount <= 0) return null;

  return {
    keptLineNos: new Set(active.map(entry => entry.lineNo)),
    rootLineNo: active[0]!.lineNo,
    keptCount: active.length,
    droppedCount,
  };
}

/** Moves an old full segment into `sessions/archive/` safely even across filesystems. */
async function archiveOldSegment(oldFile: string, archiveFile: string): Promise<void> {
  try {
    await rename(oldFile, archiveFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EXDEV") throw error;
    await copyFile(oldFile, archiveFile);
    await rm(oldFile, { force: true });
  }
}

/** Streams an existing Pi `.jsonl` session file into a fresh lightweight active segment containing only the
 * header (same sessionId + `parentSession` link), the latest compaction checkpoint, any kept pre-compaction
 * entries referenced by `firstKeptEntryId`, and all entries after the compaction. Preserves the old full file
 * untouched under `<sessionsDir>/archive/` and commits the new path atomically via `onRelocate` before archiving. */
export async function rotatePiSessionFile(options: {
  sessionFile: string;
  sessionsDir: string;
  minBytes?: number;
  onRelocate: (nextFile: string) => void;
}): Promise<SegmentRotationResult> {
  const { sessionFile, sessionsDir, minBytes = 0, onRelocate } = options;
  let beforeBytes = 0;
  try {
    beforeBytes = (await stat(sessionFile)).size;
  } catch {
    return { rotated: false, nextFile: sessionFile, beforeBytes: 0, afterBytes: 0, droppedEntries: 0, keptEntries: 0 };
  }
  if (beforeBytes < minBytes) {
    return { rotated: false, nextFile: sessionFile, beforeBytes, afterBytes: beforeBytes, droppedEntries: 0, keptEntries: 0 };
  }

  const { header, entries } = await scanSessionMetadata(sessionFile);
  if (!header || header.version < 2) {
    return { rotated: false, nextFile: sessionFile, beforeBytes, afterBytes: beforeBytes, droppedEntries: 0, keptEntries: entries.length };
  }

  const plan = selectActiveSegment(entries);
  if (!plan) {
    return { rotated: false, nextFile: sessionFile, beforeBytes, afterBytes: beforeBytes, droppedEntries: 0, keptEntries: entries.length };
  }

  const archiveDir = join(sessionsDir, "archive");
  await mkdir(archiveDir, { recursive: true, mode: 0o700 });
  const archiveFile = uniqueJsonlPath(archiveDir, basename(sessionFile));
  const nextBase = `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
  const nextFile = uniqueJsonlPath(sessionsDir, nextBase, sessionFile);
  const tmpFile = `${nextFile}.tmp`;

  // Pass 2: stream only active lines into the new segment file.
  const out = createWriteStream(tmpFile, { encoding: "utf8", mode: 0o600 });
  const input = createReadStream(sessionFile, { encoding: "utf8", highWaterMark: 256 * 1024 });
  const rl = createInterface({ input, crlfDelay: Infinity });
  const writeLine = async (line: string) => {
    if (!out.write(`${line}\n`)) await once(out, "drain");
  };

  try {
    await writeLine(JSON.stringify({
      type: "session",
      version: 3,
      id: header.id,
      timestamp: new Date().toISOString(),
      cwd: header.cwd,
      parentSession: archiveFile,
    }));

    let lineNo = 0;
    for await (const raw of rl) {
      const currentLine = lineNo++;
      if (!plan.keptLineNos.has(currentLine)) continue;
      if (currentLine === plan.rootLineNo || header.version < 3) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (currentLine === plan.rootLineNo) parsed.parentId = null;
        if (header.version < 3 && parsed.type === "message" && parsed.message && typeof parsed.message === "object") {
          const msg = parsed.message as Record<string, unknown>;
          if (msg.role === "hookMessage") msg.role = "custom";
        }
        await writeLine(JSON.stringify(parsed));
      } else {
        await writeLine(raw);
      }
    }
    out.end();
    await finished(out);
  } catch (error) {
    rl.close();
    input.destroy();
    out.destroy();
    await rm(tmpFile, { force: true }).catch(() => {});
    throw error;
  } finally {
    rl.close();
    input.destroy();
  }

  // ACID 3-step commit: publish new segment -> commit DB pointer -> archive old segment.
  await rename(tmpFile, nextFile);
  onRelocate(nextFile);
  await archiveOldSegment(sessionFile, archiveFile);
  const afterBytes = (await stat(nextFile).catch(() => ({ size: 0 }))).size;
  return {
    rotated: true,
    nextFile,
    archiveFile,
    beforeBytes,
    afterBytes,
    droppedEntries: plan.droppedCount,
    keptEntries: plan.keptCount,
  };
}
