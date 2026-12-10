import type { ContextUsage, ModelSelection } from "./runtime.js";
import type { PromptChange } from "./prompt.js";

/** How one prompt ended; `error` carries the backend's own failure message. */
export type PromptResult = { outcome: "completed" | "interrupted" } | { outcome: "failed"; error: string };

/** Capabilities declared by a `BotSession` backend so `AgentRuntime` and `BotInbox` adapt to
 * Pi SDK vs external CLI backends without backend-specific conditionals. */
export interface SessionCapabilities {
  /** Stable execution backend identifier (e.g. `"pi"`, `"cli:agy"`). Switching to a different backend
   * disposes and recreates the session instead of calling `configure()` in place. */
  readonly backendKind: string;
  /** When true, the backend manages context compaction natively; Jarvy skips forced handoff watermarks. */
  readonly nativeCompaction: boolean;
  /** Whether mid-turn `steer()` injection is supported; when false, notices remain queued for the next turn. */
  readonly supportsSteer: boolean;
}

export const PI_SESSION_CAPABILITIES: SessionCapabilities = {
  backendKind: "pi",
  nativeCompaction: false,
  supportsSteer: true,
};

export interface BotSession {
  readonly capabilities: SessionCapabilities;
  readonly context?: ContextUsage;
  readonly thinkingLevel?: string;
  readonly sessionId: string;
  readonly sessionFile: string;
  prompt(xml: string): Promise<PromptResult>;
  /** Queues a notice into the running turn (A39): delivered after the current tool batch, before the next
   * request. Only while a prompt is active; otherwise the caller keeps it for the next batch. */
  steer(xml: string): boolean;
  requestAbort(): void;
  configure(selection: ModelSelection): Promise<string>;
  /** How the live system prompt differs from the newest one the model knows (A56); null when it doesn't. */
  promptChange(): PromptChange | null;
  /** That change went to the model with a batch. */
  promptTold(change: PromptChange): void;
  /** Appends a self-authored compaction checkpoint directly to the session (A99), dropping prior context. */
  handoff(summary: string, tokensBefore: number): void;
  /** True when the session compacted since opening and should rotate to a fresh segment file at the next safe
   * turn boundary (keeps the active JSONL small and rebuilds the live system prompt). */
  readonly needsSegmentRotation?: boolean;
  /** Rotates the persisted session file into a fresh lightweight segment after the session has been disposed. */
  rotateSegment?(): Promise<void>;
  /** Optional active external subprocess metadata for System Health RSS attribution (A118). */
  processInfo?(): { pid: number; kind: "cli" | "other"; label: string; startedAt: number } | null;
  dispose(): Promise<void>;
}
