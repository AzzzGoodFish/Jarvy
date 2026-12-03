import { existsSync } from "node:fs";
import { readFile as readLocalFile, stat as statLocalFile } from "node:fs/promises";
import { posix, resolve as resolvePath, sep } from "node:path";
import { Type } from "typebox";
import { IMAGE_SNIFF_BYTES, imageKind } from "./image-kind.js";
import type { WorkspaceCallContext, WorkspaceTool } from "./workspace-types.js";

const DEFAULT_MAX_LINES = 2000;
const DEFAULT_MAX_BYTES = 50 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface FileToolsOptions {
  /** Override max UTF-8 bytes returned inline by `read` (defaults to 50 KB). */
  maxInlineBytes?: number;
  /** Control-plane `<botWorkspace>/temp` directory for zero-cold-boot `temp/` reads when the Bot's sandbox is stopped. */
  localTempDir?: string;
  /** Returns true when the Bot's own computer sandbox is currently running. */
  isOwnSandboxRunning?: () => boolean;
}

const readSchema = Type.Object({
  path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
  offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
});

const readOutputSchema = Type.Union([
  Type.String(),
  Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
]);

const writeSchema = Type.Object({
  path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
  content: Type.String({ description: "Content to write to the file" }),
});

const replaceEditSchema = Type.Object({
  oldText: Type.String({
    description: "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
  }),
  newText: Type.String({ description: "Replacement text for this targeted edit." }),
});

const editSchema = Type.Object({
  path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
  edits: Type.Array(replaceEditSchema, {
    description: "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
  }),
});

/** Serializes concurrent mutations to the same file path inside the same work environment. */
const mutationQueues = new Map<string, Promise<void>>();
async function withFileMutationQueue<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = mutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = prev.catch(() => {}).then(() => gate);
  mutationQueues.set(key, tail);
  await prev.catch(() => {});
  try {
    return await work();
  } finally {
    release();
    if (mutationQueues.get(key) === tail) mutationQueues.delete(key);
  }
}

function resolveEnvPath(rawPath: string, cwd: string): string {
  const cleaned = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
  return posix.resolve(cwd, cleaned);
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Operation aborted");
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

interface HeadTruncation {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  outputLines: number;
  firstLineExceedsLimit: boolean;
}

function truncateHead(lines: readonly string[], maxBytes: number): HeadTruncation {
  const kept: string[] = [];
  let bytes = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf-8");
    const added = lineBytes + (kept.length > 0 ? 1 : 0);
    if (i === 0 && lineBytes > maxBytes) {
      return { content: "", truncated: true, truncatedBy: "bytes", outputLines: 0, firstLineExceedsLimit: true };
    }
    if (kept.length >= DEFAULT_MAX_LINES) {
      return { content: kept.join("\n"), truncated: true, truncatedBy: "lines", outputLines: kept.length, firstLineExceedsLimit: false };
    }
    if (bytes + added > maxBytes) {
      return { content: kept.join("\n"), truncated: true, truncatedBy: "bytes", outputLines: kept.length, firstLineExceedsLimit: false };
    }
    kept.push(line);
    bytes += added;
  }
  return { content: kept.join("\n"), truncated: false, truncatedBy: null, outputLines: kept.length, firstLineExceedsLimit: false };
}

/** Resolves `<envCwd>/temp/<rel>` safely inside `localTempDir`, returning null for any path outside `temp/`. */
function resolveLocalTempFallback(localTempDir: string | undefined, envCwd: string, absolutePath: string): string | null {
  if (!localTempDir) return null;
  const prefix = `${posix.resolve(envCwd, "temp")}/`;
  if (!absolutePath.startsWith(prefix)) return null;
  const rel = absolutePath.slice(prefix.length);
  if (!rel || rel.split("/").some(part => !part || part === "." || part === "..")) return null;
  const root = resolvePath(localTempDir);
  const target = resolvePath(root, rel);
  return target.startsWith(`${root}${sep}`) ? target : null;
}

function isSingleEditInput(value: unknown): value is { oldText: string; newText: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as { oldText?: unknown; newText?: unknown };
  return typeof record.oldText === "string" && typeof record.newText === "string";
}

export function prepareEditArguments(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const args = { ...(input as Record<string, unknown>) };
  if (typeof args.edits === "string") {
    try {
      const parsed: unknown = JSON.parse(args.edits);
      if (Array.isArray(parsed)) args.edits = parsed;
      else if (isSingleEditInput(parsed)) args.edits = [parsed];
    } catch { /* let validator report */ }
  } else if (isSingleEditInput(args.edits)) {
    args.edits = [args.edits];
  }
  if (typeof args.oldText === "string" && typeof args.newText === "string") {
    const edits = Array.isArray(args.edits) ? [...args.edits] : [];
    edits.push({ oldText: args.oldText, newText: args.newText });
    delete args.oldText;
    delete args.newText;
    args.edits = edits;
  }
  return args;
}

interface TextEdit { oldText: string; newText: string }

/** Maps each character offset in LF-normalized text back to its start offset in the original CRLF/LF string. */
function buildOffsetMap(original: string): number[] {
  const map: number[] = [];
  for (let i = 0; i < original.length; i++) {
    map.push(i);
    if (original[i] === "\r" && original[i + 1] === "\n") i++;
  }
  map.push(original.length);
  return map;
}

function applyEdits(rawContent: string, edits: readonly TextEdit[], displayPath: string): string {
  const hasBom = rawContent.startsWith("\uFEFF");
  const bom = hasBom ? "\uFEFF" : "";
  const original = hasBom ? rawContent.slice(1) : rawContent;
  const usesCrlf = original.includes("\r\n");
  const normalized = usesCrlf ? original.replace(/\r\n/g, "\n") : original;

  const matches: Array<{ start: number; end: number; replacement: string }> = [];
  for (const edit of edits) {
    if (typeof edit?.oldText !== "string" || typeof edit?.newText !== "string") {
      throw new Error("Edit tool input is invalid. Every item in edits must have string oldText and newText.");
    }
    const oldNorm = edit.oldText.replace(/\r\n/g, "\n");
    const newNorm = edit.newText.replace(/\r\n/g, "\n");
    if (!oldNorm.length) throw new Error(`Edit oldText must not be empty when editing ${displayPath}.`);
    const first = normalized.indexOf(oldNorm);
    if (first < 0) {
      throw new Error(`Could not find the exact text in ${displayPath}. The oldText must match exactly including all whitespace and newlines.`);
    }
    const second = normalized.indexOf(oldNorm, first + 1);
    if (second >= 0) {
      let count = 2, cursor = second + 1;
      while ((cursor = normalized.indexOf(oldNorm, cursor)) >= 0) { count++; cursor++; }
      throw new Error(`Found ${count} occurrences of the text in ${displayPath}. The text must be unique. Please provide more context to make it unique.`);
    }
    matches.push({ start: first, end: first + oldNorm.length, replacement: usesCrlf ? newNorm.replace(/\n/g, "\r\n") : newNorm });
  }

  matches.sort((a, b) => a.start - b.start);
  for (let i = 1; i < matches.length; i++) {
    if (matches[i - 1]!.end > matches[i]!.start) {
      throw new Error(`Edits overlap in ${displayPath}. Merge overlapping or adjacent edits into one replacement.`);
    }
  }

  const offsetMap = usesCrlf ? buildOffsetMap(original) : null;
  let result = original;
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i]!;
    const origStart = offsetMap ? offsetMap[match.start]! : match.start;
    const origEnd = offsetMap ? offsetMap[match.end]! : match.end;
    result = result.slice(0, origStart) + match.replacement + result.slice(origEnd);
  }
  if (result === original) {
    throw new Error(`No changes made to ${displayPath}. The replacement produced identical content.`);
  }
  return bom + result;
}

/** Engine-neutral `read`, `write`, and `edit` tools operating on Jarvy's `WorkEnvironment` (A50). */
export function fileTools(current: () => WorkspaceCallContext, options: FileToolsOptions = {}): WorkspaceTool[] {
  const maxBytes = Math.max(1024, options.maxInlineBytes ?? DEFAULT_MAX_BYTES);
  const read: WorkspaceTool = {
    name: "read",
    description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(maxBytes)} (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
    promptSnippet: "Read file contents",
    promptGuidelines: ["Use read to examine files instead of cat or sed."],
    parameters: readSchema,
    outputSchema: readOutputSchema,
    execute: async (rawParams, context) => {
      checkAborted(context.signal);
      const { path, offset, limit } = rawParams as { path: string; offset?: number; limit?: number };
      const { env } = current();
      const baseCwd = context.cwd || env.cwd;
      const absolutePath = resolveEnvPath(path, baseCwd);
      const localFallback = env.kind === "computer" && !env.local
        ? resolveLocalTempFallback(options.localTempDir, baseCwd, absolutePath)
        : null;
      let useLocalTemp = Boolean(localFallback && options.isOwnSandboxRunning && !options.isOwnSandboxRunning() && existsSync(localFallback));
      if (!useLocalTemp && !await env.exists(absolutePath)) {
        if (localFallback && existsSync(localFallback)) {
          useLocalTemp = true;
        } else {
          throw Object.assign(new Error(`ENOENT: no such file or directory, access '${absolutePath}'`), { code: "ENOENT" });
        }
      }
      checkAborted(context.signal);
      const headBytes = useLocalTemp
        ? (await readLocalFile(localFallback!)).subarray(0, IMAGE_SNIFF_BYTES)
        : await env.head(absolutePath, IMAGE_SNIFF_BYTES);
      const mimeType = imageKind(headBytes);
      checkAborted(context.signal);
      if (mimeType) {
        const size = useLocalTemp
          ? (await statLocalFile(localFallback!)).size
          : await env.fileSize(absolutePath);
        if (size !== null && size > MAX_IMAGE_BYTES) {
          const note = `Read image file [${mimeType}]\nImage is ${formatSize(size)}, which exceeds the ${formatSize(MAX_IMAGE_BYTES)} read limit. Resize or inspect a smaller copy.`;
          return { text: note, structuredContent: note };
        }
        const buffer = useLocalTemp ? await readLocalFile(localFallback!) : await env.readFile(absolutePath);
        checkAborted(context.signal);
        if (buffer.length > MAX_IMAGE_BYTES) {
          const note = `Read image file [${mimeType}]\nImage is ${formatSize(buffer.length)}, which exceeds the ${formatSize(MAX_IMAGE_BYTES)} read limit. Resize or inspect a smaller copy.`;
          return { text: note, structuredContent: note };
        }
        const data = buffer.toString("base64");
        const note = `Read image file [${mimeType}]`;
        return {
          text: note,
          images: [{ data, mimeType }],
          structuredContent: { type: "image", data, mimeType, note },
        };
      }
      const buffer = useLocalTemp ? await readLocalFile(localFallback!) : await env.readFile(absolutePath);
      checkAborted(context.signal);
      const allLines = buffer.toString("utf-8").split("\n");
      const totalFileLines = allLines.length;
      const startLine = offset ? Math.max(0, Math.floor(offset) - 1) : 0;
      const startLineDisplay = startLine + 1;
      if (startLine >= totalFileLines) {
        throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
      }
      const endLine = limit === undefined ? totalFileLines : Math.min(startLine + Math.max(0, Math.floor(limit)), totalFileLines);
      const selected = allLines.slice(startLine, endLine);
      const truncation = truncateHead(selected, maxBytes);
      const userLimitedLines = limit === undefined ? undefined : endLine - startLine;

      let outputText: string;
      let details: unknown;
      if (truncation.firstLineExceedsLimit) {
        const firstLineSize = formatSize(Buffer.byteLength(selected[0] ?? "", "utf-8"));
        outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(maxBytes)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${maxBytes}]`;
        details = { truncation };
      } else if (truncation.truncated) {
        const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
        const nextOffset = endLineDisplay + 1;
        outputText = truncation.content + (truncation.truncatedBy === "lines"
          ? `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`
          : `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(maxBytes)} limit). Use offset=${nextOffset} to continue.]`);
        details = { truncation };
      } else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
        const remaining = totalFileLines - (startLine + userLimitedLines);
        const nextOffset = startLine + userLimitedLines + 1;
        outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
      } else {
        outputText = truncation.content;
      }
      return { text: outputText, details, structuredContent: outputText };
    },
  };

  const write: WorkspaceTool = {
    name: "write",
    description: "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
    promptSnippet: "Create or overwrite files",
    promptGuidelines: ["Use write only for new files or complete rewrites."],
    parameters: writeSchema,
    execute: async (rawParams, context) => {
      const { path, content } = rawParams as { path: string; content: string };
      const { env } = current();
      const absolutePath = resolveEnvPath(path, context.cwd || env.cwd);
      const dir = posix.dirname(absolutePath);
      return withFileMutationQueue(`${env.id}\0${absolutePath}`, async () => {
        checkAborted(context.signal);
        await env.mkdir(dir);
        checkAborted(context.signal);
        await env.writeFile(absolutePath, content);
        checkAborted(context.signal);
        return { text: `Successfully wrote to ${path}` };
      });
    },
  };

  const edit: WorkspaceTool = {
    name: "edit",
    description: "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
    promptSnippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
    promptGuidelines: [
      "Use edit for targeted changes. Batch changes to one file in a single call.",
      "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
    ],
    parameters: editSchema,
    prepareArguments: prepareEditArguments,
    execute: async (rawParams, context) => {
      const prepared = prepareEditArguments(rawParams) as { path: string; edits?: TextEdit[] };
      if (!prepared || typeof prepared.path !== "string" || !Array.isArray(prepared.edits) || prepared.edits.length === 0) {
        throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
      }
      const { path, edits } = prepared;
      const { env } = current();
      const absolutePath = resolveEnvPath(path, context.cwd || env.cwd);
      return withFileMutationQueue(`${env.id}\0${absolutePath}`, async () => {
        checkAborted(context.signal);
        if (!await env.exists(absolutePath)) {
          throw new Error(`Could not edit file: ${path}. Error code: ENOENT.`);
        }
        checkAborted(context.signal);
        const rawContent = (await env.readFile(absolutePath)).toString("utf-8");
        checkAborted(context.signal);
        const updated = applyEdits(rawContent, edits, path);
        checkAborted(context.signal);
        await env.writeFile(absolutePath, updated);
        checkAborted(context.signal);
        return { text: `Successfully replaced ${edits.length} block(s) in ${path}.` };
      });
    },
  };

  return [read, write, edit];
}
