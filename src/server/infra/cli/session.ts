import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import type { Bot } from "../../shared/models.js";
import type { HistoryDraft } from "../../shared/history.js";
import type { WorkEnvironment } from "../../shared/environment.js";
import type { CommandJobs } from "../../shared/jobs.js";
import type { LiveEvent } from "../../shared/live.js";
import type { PromptPart } from "../../shared/prompt.js";
import { PromptLog, type PromptChange } from "../../shared/prompt-change.js";
import { RuntimeFault, type BotPhase, type ContextUsage, type ModelSelection } from "../../shared/runtime.js";
import type { SecretAccess } from "../../shared/secret.js";
import type { BotSession, PromptResult, SessionCapabilities } from "../../shared/session.js";
import type { ToolDefinition } from "../../shared/tools.js";
import type { Store } from "../storage/store.js";
import { EnvironmentAnnouncer, workspaceTools } from "../tools/workspace.js";
import type { CliDriver, CliStreamEvent, CliUsage } from "./driver.js";
import type { JarvyMcpBridge, McpBridgeLease } from "./mcp-bridge.js";
import {
  buildCliAssistantDraft, buildCliUserDraft, isCompactionDrop, type PersistedCliSession, prepareSpillFile,
  readPersistedCliSession, resolveEffectiveCliModel, stopCliProcess, sumCliUsages, writePersistedCliSession,
} from "./session-helpers.js";

const DEFAULT_IDLE_EVICT_MS = 5 * 60_000;
const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const MAX_STDERR_BYTES = 8 * 1024;
const CLI_MAX_INLINE_BYTES = 9_200;
const CLI_READ_MAX_BYTES = 8_800;

export interface CliSessionOptions {
  store: Store;
  bot: Bot;
  selection: ModelSelection;
  driver: CliDriver;
  bridge: JarvyMcpBridge;
  tools: readonly ToolDefinition[];
  systemPrompt: () => readonly PromptPart[];
  onHistory?: (message: HistoryDraft) => void | Promise<void>;
  activity: (phase: BotPhase) => void;
  live?: (event: LiveEvent) => void;
  environment: () => WorkEnvironment;
  environmentName?: () => string;
  isOwnSandboxRunning?: () => boolean;
  writeTempFile?: (name: string, content: string, signal?: AbortSignal) => Promise<string>;
  jobs: CommandJobs;
  secrets?: SecretAccess;
  /** Override idle process eviction delay in ms (defaults to `JARVY_CLI_IDLE_MS` or 5 min). */
  idleEvictMs?: number;
}

interface ActiveTurn {
  readonly abort: AbortController; readonly openBlocks: Map<string, "text" | "thinking">;
  readonly textParts: string[]; readonly thinkingParts: string[]; readonly stepUsages: Map<number, CliUsage>;
  resolve(result: PromptResult): void;
}

/** Generic `BotSession` backed by an official CLI agent subprocess (`agy`, etc.), wired to Jarvy's loopback
 * `JarvyMcpBridge` for all tools, with lazy spawn and idle process eviction for low-RAM servers. */
export class CliSession implements BotSession {
  readonly capabilities: SessionCapabilities;
  private readonly agentDir: string;
  private readonly statePath: string;
  private readonly envAnnouncer = new EnvironmentAnnouncer();
  private readonly prompts: PromptLog;
  private readonly initialPromptParts: readonly PromptPart[];
  private readonly idleEvictMs: number;
  private selection: ModelSelection;
  private conversationId: string | null;
  private readonly fallbackSessionId: string;
  private registeredToolNames: string[] = [];
  private spillSeq = 0;
  private lease!: McpBridgeLease;
  private child: ChildProcess | null = null;
  private childStartedAt = 0;
  private stdoutReader: ReadlineInterface | null = null;
  private childModelId: string | null = null;
  private stoppingProcess: Promise<void> = Promise.resolve();
  private stderrTail = "";
  private activeTurn: ActiveTurn | null = null;
  private wantsAbort = false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private lastContext?: ContextUsage;
  private lastContextTokens?: number;
  private disposed = false;

  private constructor(
    private readonly options: CliSessionOptions,
    private providerName: string, private contextWindow: number,
    private effectiveModelId: string, private effectiveThinkingLevel: string,
    persisted: PersistedCliSession | null,
  ) {
    this.capabilities = { backendKind: options.driver.backendKind, nativeCompaction: true, supportsSteer: false };
    this.agentDir = join(dirname(options.bot.workspacePath), "agent", `cli-${options.driver.id}`);
    this.statePath = join(this.agentDir, "session.json");
    this.conversationId = persisted?.conversationId ?? null;
    this.prompts = new PromptLog(options.systemPrompt, this.conversationId ? (persisted?.promptParts ?? []) : undefined);
    this.initialPromptParts = this.conversationId ? (persisted?.initialPromptParts ?? persisted?.promptParts ?? []) : this.prompts.parts;
    this.lastContextTokens = persisted?.lastContextTokens;
    this.selection = { ...options.selection };
    this.fallbackSessionId = this.conversationId ?? `cli-${randomUUID()}`;
    const envIdle = Number(process.env.JARVY_CLI_IDLE_MS);
    this.idleEvictMs = options.idleEvictMs ?? (Number.isFinite(envIdle) && envIdle >= 0 ? envIdle : DEFAULT_IDLE_EVICT_MS);
  }

  get context(): ContextUsage | undefined { return this.lastContext; }
  get thinkingLevel(): string { return this.effectiveThinkingLevel; }
  get sessionId(): string { return this.conversationId ?? this.fallbackSessionId; }
  get sessionFile(): string { return this.statePath; }
  processInfo() { return this.child?.pid ? { pid: this.child.pid, kind: "cli" as const, label: `${this.options.bot.name} (${this.options.driver.backendKind})`, startedAt: this.childStartedAt } : null; }

  static async create(options: CliSessionOptions): Promise<CliSession> {
    const connection = options.store.connections.get(options.selection.connectionId);
    if (!connection) throw new RuntimeFault("connection_missing", "Connection not found", 404);
    const configured = connection.models.find(model => model.id === options.selection.modelId);
    if (!configured) throw new RuntimeFault("model_missing", "Model not found", 404);

    const agentDir = join(dirname(options.bot.workspacePath), "agent", `cli-${options.driver.id}`);
    await mkdir(agentDir, { recursive: true, mode: 0o700 });
    const persisted = await readPersistedCliSession(join(agentDir, "session.json"));
    const resolved = resolveEffectiveCliModel(configured, options.selection.thinkingLevel);

    const session = new CliSession(
      options,
      connection.providerName,
      configured.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      resolved.modelId,
      resolved.thinkingLevel,
      persisted,
    );

    const wsTools = workspaceTools(
      () => ({ env: options.environment(), name: options.environmentName?.() ?? "your sandbox" }),
      options.jobs,
      options.secrets,
      session.envAnnouncer,
      {
        maxInlineBytes: CLI_READ_MAX_BYTES,
        localTempDir: join(options.bot.workspacePath, "temp"),
        isOwnSandboxRunning: options.isOwnSandboxRunning,
      },
    );
    session.registeredToolNames = [...options.tools.map(t => t.name), ...wsTools.map(t => t.name)];

    const spillOutput = options.writeTempFile
      ? async (toolName: string, content: string, signal?: AbortSignal) => {
        const { filename, body } = prepareSpillFile(toolName, content, ++session.spillSeq, randomUUID().slice(0, 6));
        return options.writeTempFile!(filename, body, signal);
      }
      : undefined;

    session.lease = await options.bridge.register({
      botId: options.bot.id,
      tools: options.tools,
      workspaceTools: wsTools,
      secrets: options.secrets,
      maxInlineBytes: CLI_MAX_INLINE_BYTES,
      spillOutput,
      observer: {
        onStart: event => {
          session.closeOpenBlocks(session.activeTurn);
          options.activity("tool");
          options.live?.({ type: "tool_start", id: event.toolCallId, parentId: null, name: event.name, args: event.args });
        },
        onEnd: event => {
          options.live?.({ type: "tool_end", id: event.toolCallId, output: event.output, failed: event.failed });
        },
      },
    });

    return session;
  }

  private masked(text: string): string {
    return this.options.secrets?.masker().mask(text) ?? text;
  }

  steer(_xml: string): boolean {
    return false;
  }

  requestAbort(): void {
    this.wantsAbort = true;
    this.activeTurn?.abort.abort();
    const proc = this.child;
    if (proc && proc.exitCode === null && !proc.killed) {
      try { proc.kill("SIGINT"); } catch { /* ignore */ }
    }
  }

  async prompt(xml: string): Promise<PromptResult> {
    if (this.disposed) throw new RuntimeFault("stopping", "Session is disposed.");
    this.clearIdleTimer();
    this.wantsAbort = false;
    this.envAnnouncer.reset();

    const maskedXml = this.masked(xml);
    const turnAbort = new AbortController();
    this.lease.beginTurn(turnAbort.signal);
    this.options.live?.({ type: "start" });
    this.options.activity("dispatching");

    let outcome: PromptResult["outcome"] = "failed";
    let result: PromptResult = { outcome: "completed" };
    let recordedTurn: ActiveTurn | null = null;

    try {
      await this.recordUserHistory(maskedXml);
      await this.ensureProcess();
      const proc = this.child!;
      if (!proc.stdin || proc.stdin.destroyed) {
        throw new Error("CLI subprocess stdin is not writable");
      }

      const resultPromise = new Promise<PromptResult>(resolve => {
        recordedTurn = {
          abort: turnAbort,
          openBlocks: new Map(),
          textParts: [],
          thinkingParts: [],
          stepUsages: new Map(),
          resolve,
        };
        this.activeTurn = recordedTurn;
      });

      const line = this.options.driver.formatUserMessage(maskedXml);
      await new Promise<void>((resolve, reject) => {
        proc.stdin!.write(line, err => err ? reject(err) : resolve());
      });

      result = await resultPromise;
      outcome = result.outcome;
      await this.recordAssistantHistory(recordedTurn!, result);
      if (outcome === "completed") this.persistSession();
      return result;
    } catch (error) {
      const message = this.masked(error instanceof Error ? error.message : String(error));
      result = this.wantsAbort ? { outcome: "interrupted" } : { outcome: "failed", error: message };
      outcome = result.outcome;
      return result;
    } finally {
      this.closeOpenBlocks(recordedTurn);
      this.activeTurn = null;
      this.lease.endTurn();
      this.options.live?.({ type: "end", outcome });
      if (this.wantsAbort || outcome === "failed") {
        await this.stopProcess(1_500);
      } else {
        this.scheduleIdleEvict();
      }
    }
  }

  async configure(selection: ModelSelection): Promise<string> {
    const connection = this.options.store.connections.get(selection.connectionId);
    const configured = connection?.models.find(item => item.id === selection.modelId);
    if (!connection || !configured) throw new RuntimeFault("model_missing", "Model not found", 404);

    const resolved = resolveEffectiveCliModel(configured, selection.thinkingLevel);
    const modelChanged = resolved.modelId !== this.effectiveModelId || selection.connectionId !== this.selection.connectionId;
    this.selection = { ...selection };
    this.effectiveModelId = resolved.modelId;
    this.effectiveThinkingLevel = resolved.thinkingLevel;
    this.providerName = connection.providerName;
    this.contextWindow = configured.contextWindow ?? DEFAULT_CONTEXT_WINDOW;

    if (modelChanged) {
      if (!this.conversationId) this.prompts.take(this.options.systemPrompt);
      if (!this.activeTurn) await this.stopProcess(1_500);
    }
    return this.effectiveThinkingLevel;
  }

  promptChange(): PromptChange | null { return this.prompts.pending(this.options.systemPrompt); }
  promptTold(change: PromptChange): void { this.prompts.sent(change); this.persistSession(); }

  handoff(_summary: string, _tokensBefore: number): void {
    // CLI backends own native compaction; handoff is a no-op if ever invoked directly.
    this.prompts.take(this.options.systemPrompt);
    this.envAnnouncer.reset();
  }

  async dispose(timeoutMs = 3_000): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();
    this.requestAbort();
    this.lease?.revoke();
    await this.stopProcess(timeoutMs);
  }

  private async ensureProcess(): Promise<void> {
    await this.stoppingProcess;
    if (this.child && this.child.exitCode === null && this.childModelId === this.effectiveModelId) return;
    await this.stopProcess(1_500);

    const spec = await this.options.driver.prepareSpawn({
      agentDir: this.agentDir,
      modelId: this.effectiveModelId,
      systemPrompt: this.prompts.current,
      mcpUrl: this.lease.url,
      toolNames: this.registeredToolNames,
      conversationId: this.conversationId,
    });

    this.stderrTail = "";
    const proc = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = proc;
    this.childStartedAt = Date.now();
    this.childModelId = this.effectiveModelId;

    proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-MAX_STDERR_BYTES);
    });

    const reader = createInterface({ input: proc.stdout!, crlfDelay: Infinity });
    this.stdoutReader = reader;
    reader.on("line", line => {
      for (const event of this.options.driver.parseOutputLine(line)) {
        this.handleStreamEvent(event);
      }
    });

    const finishOnExit = (reason: string) => {
      if (this.child === proc) {
        this.child = null;
        this.childModelId = null;
      }
      if (this.stdoutReader === reader) {
        this.stdoutReader.close();
        this.stdoutReader = null;
      }
      const turn = this.activeTurn;
      if (turn) {
        this.activeTurn = null;
        turn.resolve(this.wantsAbort ? { outcome: "interrupted" } : { outcome: "failed", error: reason });
      }
    };

    proc.once("error", error => finishOnExit(error.message));
    proc.once("exit", (code, signal) => {
      const detail = this.stderrTail.trim() || `CLI process exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})`;
      finishOnExit(detail);
    });
  }

  private handleStreamEvent(event: CliStreamEvent): void {
    const turn = this.activeTurn;
    if (event.type === "init") {
      this.setConversationId(event.conversationId);
      return;
    }
    if (event.type === "usage") {
      this.recordStepUsage(event.usage, turn, event.stepIndex);
      return;
    }
    if (!turn) return;

    if (event.type === "thinking_delta") {
      this.options.activity("thinking");
      const key = `t:${event.stepIndex}`;
      if (!turn.openBlocks.has(key)) {
        turn.openBlocks.set(key, "thinking");
        this.options.live?.({ type: "block_start", key, kind: "thinking" });
      }
      const delta = this.masked(event.delta);
      turn.thinkingParts.push(delta);
      this.options.live?.({ type: "block_delta", key, kind: "thinking", delta });
      return;
    }

    if (event.type === "text_delta") {
      this.options.activity("texting");
      const key = `x:${event.stepIndex}`;
      if (!turn.openBlocks.has(key)) {
        turn.openBlocks.set(key, "text");
        this.options.live?.({ type: "block_start", key, kind: "text" });
      }
      const delta = this.masked(event.delta);
      turn.textParts.push(delta);
      this.options.live?.({ type: "block_delta", key, kind: "text", delta });
      return;
    }

    if (event.type === "result") {
      if (event.conversationId) this.setConversationId(event.conversationId);
      if (!turn.textParts.length && event.response) {
        turn.textParts.push(this.masked(event.response));
      }
      this.closeOpenBlocks(turn);
      this.activeTurn = null;
      if (event.status === "completed") {
        turn.resolve({ outcome: "completed" });
      } else if (event.status === "interrupted" || this.wantsAbort) {
        turn.resolve({ outcome: "interrupted" });
      } else {
        turn.resolve({ outcome: "failed", error: this.masked(event.error?.trim() || this.stderrTail.trim() || "CLI turn failed") });
      }
    }
  }

  /** Records one LLM step's usage and updates context occupancy (never fed conversation-cumulative `result.usage`). */
  private recordStepUsage(usage: CliUsage, turn: ActiveTurn | null, stepIndex?: number): void {
    if (turn) turn.stepUsages.set(stepIndex ?? turn.stepUsages.size, usage);
    const tokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + usage.outputTokens;
    if (tokens <= 0) return;
    const compacted = isCompactionDrop(this.lastContextTokens, tokens);
    this.lastContextTokens = tokens;
    if (compacted) {
      this.prompts.resetTold(this.initialPromptParts);
      this.persistSession();
    }
    this.lastContext = { tokens, contextWindow: this.contextWindow, percent: this.contextWindow > 0 ? (tokens / this.contextWindow) * 100 : null, stale: false };
  }

  private persistSession(): void {
    if (!this.conversationId) return;
    void writePersistedCliSession(this.statePath, {
      conversationId: this.conversationId, modelId: this.effectiveModelId, updatedAt: Date.now(),
      initialPromptParts: this.initialPromptParts, promptParts: this.prompts.parts,
      ...(this.lastContextTokens !== undefined ? { lastContextTokens: this.lastContextTokens } : {}),
    }).catch(() => {});
  }

  private setConversationId(id: string): void {
    if (!id || id === this.conversationId) return;
    this.conversationId = id;
    this.persistSession();
  }

  private closeOpenBlocks(turn: ActiveTurn | null): void {
    if (!turn) return;
    for (const key of turn.openBlocks.keys()) this.options.live?.({ type: "block_end", key });
    turn.openBlocks.clear();
  }

  private scheduleIdleEvict(): void {
    this.clearIdleTimer();
    if (this.disposed || !this.child || this.idleEvictMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.activeTurn && this.child) {
        void this.stopProcess(3_000);
      }
    }, this.idleEvictMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private stopProcess(timeoutMs: number): Promise<void> {
    this.clearIdleTimer();
    const proc = this.child;
    const reader = this.stdoutReader;
    this.child = null;
    this.childModelId = null;
    this.stdoutReader = null;
    reader?.close();
    const task = this.stoppingProcess.catch(() => {}).then(() => stopCliProcess(proc, timeoutMs));
    this.stoppingProcess = task;
    return task;
  }

  private async recordUserHistory(xml: string): Promise<void> {
    if (!this.options.onHistory) return;
    await this.options.onHistory(buildCliUserDraft(xml, this.options.driver.id, this.conversationId));
  }

  private async recordAssistantHistory(turn: ActiveTurn, result: PromptResult): Promise<void> {
    if (!this.options.onHistory) return;
    await this.options.onHistory(buildCliAssistantDraft({
      provider: this.providerName,
      modelId: this.selection.modelId,
      driverId: this.options.driver.id,
      conversationId: this.conversationId,
      thinking: turn.thinkingParts.join(""),
      text: turn.textParts.join(""),
      usage: sumCliUsages(turn.stepUsages.values()),
      result,
    }));
  }
}
