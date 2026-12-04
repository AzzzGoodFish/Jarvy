import type { CliBackendStatus, ConfiguredModel, QuotaWindow } from "../../../contract/models.js";

export interface CliQuotaReading {
  windows: QuotaWindow[];
  plan?: string;
}

export interface CliUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
}

export type CliStreamEvent =
  | { type: "init"; conversationId: string; model?: string }
  | { type: "text_delta"; stepIndex: number; delta: string }
  | { type: "thinking_delta"; stepIndex: number; delta: string }
  | { type: "usage"; stepIndex?: number; usage: CliUsage }
  | { type: "result"; conversationId?: string; status: "completed" | "interrupted" | "failed"; response?: string; error?: string; usage?: CliUsage };

export interface CliSpawnParams {
  /** Bot-private directory for CLI agent metadata (never the Bot's user workspace). */
  agentDir: string;
  modelId: string;
  systemPrompt: string;
  mcpUrl: string;
  /** Tool names exposed on the loopback MCP bridge (marked eager so the CLI never asks to read host schema files). */
  toolNames?: readonly string[];
  conversationId?: string | null;
}

export interface CliSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

/** Pluggable contract for official CLI-backed agent engines (`agy`, etc.). */
export interface CliDriver {
  readonly id: string;
  readonly backendKind: string;
  readonly binary: string;
  /** Checks binary availability, version, and authentication state without spending model turns. */
  probe(signal?: AbortSignal): Promise<CliBackendStatus>;
  /** Lists available models from the CLI and normalizes them to Jarvy's `ConfiguredModel` format. */
  listModels(signal?: AbortSignal): Promise<ConfiguredModel[]>;
  /** Optional subscription quota check (e.g. `agy -p /usage`). */
  checkQuota?(signal?: AbortSignal): Promise<CliQuotaReading>;
  /** Prepares isolated config/agent files and returns spawn arguments & memory-governed env. */
  prepareSpawn(params: CliSpawnParams): Promise<CliSpawnSpec>;
  /** Formats a user prompt batch as one stdin payload line. */
  formatUserMessage(text: string): string;
  /** Parses one stdout NDJSON line into zero or more normalized `CliStreamEvent`s. */
  parseOutputLine(line: string): CliStreamEvent[];
  /** Optional cleanup when deleting a Bot or discarding a CLI conversation. */
  cleanConversation?(conversationId: string): Promise<void>;
}
