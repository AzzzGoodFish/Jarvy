import type { ChildProcess } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { HistoryContent, HistoryDraft, JsonValue } from "../../shared/history.js";
import type { PromptResult } from "../../shared/session.js";
import type { CliUsage } from "./driver.js";

export interface PersistedCliSession {
  conversationId: string | null;
  modelId: string;
  updatedAt: number;
}

export async function readPersistedCliSession(path: string): Promise<PersistedCliSession | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<PersistedCliSession>;
    if (typeof parsed.conversationId === "string" && parsed.conversationId.length > 0) {
      return {
        conversationId: parsed.conversationId,
        modelId: typeof parsed.modelId === "string" ? parsed.modelId : "",
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      };
    }
  } catch { /* no persisted session yet */ }
  return null;
}

export async function writePersistedCliSession(path: string, state: PersistedCliSession): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  await rename(tmp, path);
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
      total_tokens: params.usage.totalTokens ?? (params.usage.inputTokens + params.usage.outputTokens),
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
