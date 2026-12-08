import type { ChildProcess } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConfiguredModel } from "../../../contract/models.js";
import type { HistoryContent, HistoryDraft, JsonValue } from "../../shared/history.js";
import type { PromptPart } from "../../shared/prompt.js";
import type { PromptResult } from "../../shared/session.js";
import type { CliUsage } from "./driver.js";

const ORDERED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Resolves a Bot's `(ConfiguredModel, thinkingLevel)` selection to the concrete CLI `--model` slug.
 * When `thinkingLevelMap` maps effort levels to concrete slugs (e.g. `low -> gemini-4-neon-low`), clamps to the
 * nearest supported level and returns its mapped slug; otherwise passes `configured.id` directly for compatibility. */
export function resolveEffectiveCliModel(
  configured: Pick<ConfiguredModel, "id" | "reasoning" | "thinkingLevelMap">,
  requestedLevel: string,
): { modelId: string; thinkingLevel: string } {
  const map = configured.thinkingLevelMap ?? {};
  const supported = ORDERED_THINKING_LEVELS.filter(level => typeof map[level] === "string" && map[level]!.trim().length > 0);
  if (!supported.length) {
    return { modelId: configured.id, thinkingLevel: configured.reasoning ? requestedLevel : "off" };
  }
  const desired = requestedLevel === "auto" ? "medium" : requestedLevel;
  const direct = map[desired];
  if (typeof direct === "string" && direct.trim().length > 0) {
    return { modelId: direct.trim(), thinkingLevel: desired };
  }
  const desiredIdx = ORDERED_THINKING_LEVELS.indexOf(desired as typeof ORDERED_THINKING_LEVELS[number]);
  let best = supported[0]!;
  if (desiredIdx >= 0) {
    let bestDist = Infinity;
    for (const candidate of supported) {
      const dist = Math.abs(ORDERED_THINKING_LEVELS.indexOf(candidate) - desiredIdx);
      if (dist < bestDist) {
        bestDist = dist;
        best = candidate;
      }
    }
  }
  return { modelId: map[best]!.trim(), thinkingLevel: best };
}

/** Bumped whenever CLI MCP attachment changes incompatibly (v2: workspace `.agents/mcp_config.json` eager tools).
 * Resuming a pre-v2 `agy` conversation that embedded an ephemeral loopback port in `jarvy-bot.md` drops all MCP tools. */
export const CLI_SESSION_SCHEMA_VERSION = 2;

export interface PersistedCliSession {
  conversationId: string | null;
  modelId: string;
  updatedAt: number;
  schemaVersion?: number;
  /** Prompt parts frozen in the CLI conversation when it was originally created. */
  initialPromptParts?: readonly PromptPart[];
  /** Prompt parts last known by the persisted CLI conversation (so resumed conversations still receive `<instructions>` diffs after server upgrades or persona edits). */
  promptParts?: readonly PromptPart[];
  /** Last observed per-step context occupancy (tokens), used to detect native CLI compaction drops across restarts. */
  lastContextTokens?: number;
}

/** Detects a native CLI compaction from a sharp per-step context token drop (>= 40% and >= 40k tokens shed from >= 60k). */
export function isCompactionDrop(prevTokens: number | undefined, nextTokens: number): boolean {
  return prevTokens !== undefined && prevTokens >= 60_000 && nextTokens > 0
    && nextTokens <= prevTokens * 0.6 && prevTokens - nextTokens >= 40_000;
}

function parsePromptParts(raw: unknown): readonly PromptPart[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parts: PromptPart[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return undefined;
    const { name, text } = item as { name?: unknown; text?: unknown };
    if (typeof name !== "string" || typeof text !== "string") return undefined;
    parts.push({ name, text });
  }
  return parts;
}

export async function readPersistedCliSession(path: string): Promise<PersistedCliSession | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<PersistedCliSession>;
    if (
      parsed.schemaVersion === CLI_SESSION_SCHEMA_VERSION
      && typeof parsed.conversationId === "string"
      && parsed.conversationId.length > 0
    ) {
      const initialPromptParts = parsePromptParts(parsed.initialPromptParts);
      const promptParts = parsePromptParts(parsed.promptParts);
      const lastContextTokens = typeof parsed.lastContextTokens === "number" && Number.isFinite(parsed.lastContextTokens) && parsed.lastContextTokens > 0
        ? parsed.lastContextTokens : undefined;
      return {
        conversationId: parsed.conversationId,
        modelId: typeof parsed.modelId === "string" ? parsed.modelId : "",
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
        schemaVersion: CLI_SESSION_SCHEMA_VERSION,
        ...(initialPromptParts ? { initialPromptParts } : {}),
        ...(promptParts ? { promptParts } : {}),
        ...(lastContextTokens !== undefined ? { lastContextTokens } : {}),
      };
    }
  } catch { /* no persisted session yet */ }
  return null;
}

export async function writePersistedCliSession(path: string, state: PersistedCliSession): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify({ ...state, schemaVersion: CLI_SESSION_SCHEMA_VERSION }, null, 2), { mode: 0o600 });
  await rename(tmp, path);
}

/** Formats an oversized tool output for `temp/` spillover: pretty-prints valid JSON so `read(offset, limit)` paginates
 * cleanly line-by-line instead of hitting the single-line byte cap, matching explicit `to_file=true` exports. */
export function prepareSpillFile(toolName: string, content: string, seq: number, suffix: string): { filename: string; body: string } {
  const safe = toolName.replace(/[^a-zA-Z0-9_-]/g, "_");
  const trimmed = content.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return { filename: `tool-${safe}-${seq}-${suffix}.json`, body: `${JSON.stringify(JSON.parse(content), null, 2)}\n` };
    } catch { /* fall through to plain text */ }
  }
  return { filename: `tool-${safe}-${seq}-${suffix}.txt`, body: content };
}

/** Gracefully terminates a CLI subprocess by closing stdin first, then escalating SIGTERM -> SIGKILL within budget. */
export async function stopCliProcess(proc: ChildProcess | null, timeoutMs: number): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise<void>(resolve => {
    proc.once("exit", () => resolve());
    proc.once("error", () => resolve());
  });
  try { proc.stdin?.end(); } catch { /* ignore */ }
  let termTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exited,
      new Promise<void>(resolve => {
        termTimer = setTimeout(() => {
          if (proc.exitCode === null) {
            try { proc.kill("SIGTERM"); } catch { /* ignore */ }
          }
          killTimer = setTimeout(() => {
            if (proc.exitCode === null) {
              try { proc.kill("SIGKILL"); } catch { /* ignore */ }
            }
            resolve();
          }, Math.min(1_000, Math.max(200, Math.floor(timeoutMs / 3))));
          killTimer.unref?.();
        }, Math.max(100, Math.floor(timeoutMs * 0.6)));
        termTimer.unref?.();
      }),
    ]);
  } finally {
    if (termTimer) clearTimeout(termTimer);
    if (killTimer) clearTimeout(killTimer);
  }
}

export function buildCliUserDraft(xml: string, driverId: string, conversationId: string | null): HistoryDraft {
  return {
    timestamp: Date.now(),
    role: "user",
    model: null,
    usage: null,
    message: { content: [{ type: "text", text: xml }] },
    extra: { cli: { driver: driverId, conversation_id: conversationId } },
  };
}

/** Sums per-step CLI usages collected within a single turn (ignoring conversation-cumulative `result.usage`). */
export function sumCliUsages(usages: Iterable<CliUsage>): CliUsage | undefined {
  let count = 0, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, thinkingTokens = 0;
  let hasThinking = false;
  for (const u of usages) {
    count++;
    inputTokens += u.inputTokens;
    outputTokens += u.outputTokens;
    cacheReadTokens += u.cacheReadTokens ?? 0;
    if (u.thinkingTokens !== undefined) { thinkingTokens += u.thinkingTokens; hasThinking = true; }
  }
  if (!count) return undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    ...(hasThinking ? { thinkingTokens } : {}),
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
  };
}

export function buildCliAssistantDraft(params: {
  provider: string;
  modelId: string;
  driverId: string;
  conversationId: string | null;
  thinking: string;
  text: string;
  usage?: CliUsage;
  result: PromptResult;
}): HistoryDraft {
  const content: HistoryContent[] = [];
  if (params.thinking) content.push({ type: "reasoning", text: params.thinking });
  if (params.text) content.push({ type: "text", text: params.text });
  const usage: JsonValue = params.usage
    ? {
      input_tokens: params.usage.inputTokens,
      output_tokens: params.usage.outputTokens,
      cache_read_tokens: params.usage.cacheReadTokens ?? 0,
      cache_write_tokens: 0,
      total_tokens: params.usage.inputTokens + (params.usage.cacheReadTokens ?? 0) + params.usage.outputTokens,
      ...(params.usage.thinkingTokens !== undefined ? { reasoning_tokens: params.usage.thinkingTokens } : {}),
      cost: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 },
    }
    : null;
  return {
    timestamp: Date.now(),
    role: "assistant",
    model: { provider: params.provider, id: params.modelId },
    usage,
    message: {
      content,
      stop_reason: params.result.outcome === "completed" ? "completed" : params.result.outcome === "interrupted" ? "cancelled" : "error",
      ...(params.result.outcome === "failed" ? { error: params.result.error } : {}),
    },
    extra: { cli: { driver: params.driverId, conversation_id: params.conversationId } },
  };
}
