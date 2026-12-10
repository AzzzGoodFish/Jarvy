import { RuntimeFault, publicFault, type BotPhase, type SessionRef } from "../../shared/runtime.js";
import type { BotSession, PromptResult } from "../../shared/session.js";
import type { AgentRuntime as RuntimePort, RuntimeSetup, PreparedModel, BotStatus } from "./contracts.js";
import type { Urgency } from "../../shared/delivery.js";
import { HANDOFF_MAX_CONTINUES, handoffThreshold, type StagedHandoff } from "../../shared/handoff.js";
import type { HandoffPort } from "./tools/context.js";
import { BotInbox } from "./inbox.js";

export type CreateSession = (setup: RuntimeSetup, model: PreparedModel, reference: SessionRef, activity: (phase: BotPhase) => void, shouldEndTurn: () => boolean) => Promise<BotSession>;

/** Execution component: one SDK session and one input pump, not an Actor. */
export class AgentRuntime implements RuntimePort {
  private session?: BotSession;
  private setup?: RuntimeSetup;
  private model?: PreparedModel;
  private pump?: Promise<void>;
  private operations: Promise<unknown> = Promise.resolve();
  private configuring: Promise<unknown> = Promise.resolve();
  private pauses = 0;
  private stopping = false;
  private inputVersion = 0;
  private wakeVersion = 0;
  private prompting = false;
  private promptTask?: Promise<PromptResult>;
  private notices: Promise<unknown> = Promise.resolve();
  private runId: string | null = null;
  private stagedHandoff: StagedHandoff | null = null;
  private consecutiveContinues = 0;
  private status: BotStatus = { status: "stop", activity: null, context: null, error: null };
  constructor(private readonly inbox: BotInbox, private readonly createSession: CreateSession,
    private readonly onStop?: () => Promise<void>, private readonly onHandoffCommit?: (continued: boolean, continues: number) => void) {}
  get activeRunId() { return this.runId; }
  processInfo() { return this.session?.processInfo?.() ?? null; }
  private targetBackend(model: PreparedModel | undefined): string { return model?.backendKind ?? "pi"; }
  /** Current session context usage, used by `BotInbox` to attach a watermark when at/above threshold (A99).
   * Returns null when the active backend manages context compaction natively. */
  contextUsage(): { tokens: number | null; limit: number } | null {
    if (this.session?.capabilities.nativeCompaction) return null;
    const context = this.session?.context;
    return context ? { tokens: context.tokens, limit: context.contextWindow } : null;
  }
  /** Tool port for `context.handoff` (A99): validates threshold/caps and stages the handoff for immediate turn cutover. */
  handoffPort(): HandoffPort {
    return {
      available: () => !this.session?.capabilities.nativeCompaction,
      check: wantContinue => {
        const raw = this.session?.context;
        const tokens = raw?.tokens ?? null, limit = raw?.contextWindow ?? 0;
        const threshold = handoffThreshold(limit);
        if (this.session?.capabilities.nativeCompaction) {
          return { ok: false, code: "native_compaction", tokens, limit, threshold, maxContinues: HANDOFF_MAX_CONTINUES };
        }
        if (this.stagedHandoff) return { ok: false, code: "twice", tokens, limit, threshold, maxContinues: HANDOFF_MAX_CONTINUES };
        if (wantContinue && this.consecutiveContinues >= HANDOFF_MAX_CONTINUES) {
          return { ok: false, code: "continue_limit", tokens, limit, threshold, maxContinues: HANDOFF_MAX_CONTINUES };
        }
        if (tokens === null || tokens < threshold) {
          return { ok: false, code: "too_early", tokens, limit, threshold, maxContinues: HANDOFF_MAX_CONTINUES };
        }
        return { ok: true };
      },
      stage: staged => { this.stagedHandoff = staged; },
    };
  }
  private update(patch: Partial<BotStatus>) {
    const context = this.session?.context;
    this.status = { ...this.status, ...patch, context: context ? { tokens: context.tokens, limit: context.contextWindow, stale: context.stale } : null };
    this.setup?.onStatus(this.status);
  }
  private activity(phase: BotPhase) {
    this.update({ status: "running", activity: phase === "thinking" ? "reasoning" : phase === "texting" ? "texting" : phase === "tool" ? "tool_calling" : null });
  }
  /** A messages.ask call started or stopped waiting for the user (A36). */
  waitingForUser(on: boolean) {
    if (this.prompting) this.update({ status: "running", activity: on ? "asking" : "tool_calling" });
  }
  private fail(error: unknown) {
    const fault = publicFault(error);
    this.update({ status: this.session ? "idle" : "stop", activity: null, error: { code: fault.code, message: fault.message, ...(fault.params ? { params: fault.params } : {}) } });
    // An unexpected error has no public code of its own; log what it was so the run can be diagnosed.
    console.error("[bot] execution failed", { botId: this.inbox.botId, runId: this.runId, code: fault.code, ...(error instanceof RuntimeFault ? {} : { error }) });
  }
  async start(setup: RuntimeSetup): Promise<void> {
    await this.operation(async () => {
      this.stopping = false; this.setup = setup;
      try { this.model = setup.model(); await this.ensureSession(); this.update({ status: "idle", activity: null, error: null }); }
      catch (error) { this.fail(error); throw error; }
    });
  }
  private ensureSession(): Promise<BotSession> {
    // Reads this.model inside the lock so a concurrent model or backend change is never reverted by a stale selection.
    return this.exclusive(async () => {
      const targetBackend = this.targetBackend(this.model);
      if (this.session) {
        if (this.session.capabilities.backendKind === targetBackend) {
          try { await this.session.configure(this.model!.selection); return this.session; }
          catch (error) { await this.session.dispose(); this.session = undefined; throw error; }
        }
        const previous = this.session;
        this.session = undefined;
        await previous.dispose();
      }
      const reference = this.inbox.reference(this.setup!.workspace.cwd);
      this.session = await this.createSession(this.setup!, this.model!, reference, phase => this.activity(phase), () => this.stagedHandoff !== null);
      return this.session;
    });
  }
  /** Something was delivered (A41); the runtime only looks at how urgent it is. Interrupt: abort the running
   * turn and start over with everything pending (A05). Queue: steer it into the running turn, or wake an idle
   * Bot (A39). Digest: chat activity into a running turn, never a wake; otherwise it rides along with the next run (A77).
   * The delivery itself is durable. */
  deliver(urgency: Urgency): void {
    if (this.stopping) return;
    if (urgency === "digest") { if (this.prompting) this.steer("digest"); return; }
    if (urgency === "interrupt") {
      this.inputVersion++;
      if (this.prompting) this.session?.requestAbort();
      this.wake();
      return;
    }
    if (!this.prompting) { this.wake(); return; }
    this.steer("queue");
  }
  /** Puts the notices a running turn has not been told into it (A39, A77); nothing is woken. A steer that does not
   * go through leaves them for the next batch. Serialised, so two quick deliveries cannot both read the same rows. */
  private steer(urgency: "queue" | "digest") {
    if (!this.session?.capabilities.supportsSteer) return;
    this.notices = this.notices.catch(() => {}).then(async () => {
      const pending = this.inbox.notices(null, urgency);
      if (!pending || this.stopping || !this.prompting || !this.session?.capabilities.supportsSteer) return;
      if (this.session.steer(pending.xml)) this.inbox.tell(pending.ids);
    }).catch(error => { console.error("[bot] steer failed", { botId: this.inbox.botId, error }); });
  }
  private wake() { if (!this.stopping) { this.wakeVersion++; this.schedule(); } }
  private schedule() {
    if (!this.setup || !this.session || this.pump || this.stopping || this.pauses || !this.inbox.pending()) return;
    const wake = this.wakeVersion;
    this.pump = Promise.resolve().then(() => this.drain()).catch(error => this.fail(error)).finally(() => {
      this.pump = undefined;
      if (this.wakeVersion > wake) this.schedule();
    });
  }
  private async drain() {
    const repository = this.inbox.repository;
    while (!this.stopping && !this.pauses && this.inbox.pending()) {
      const session = await this.ensureSession();
      if (this.stopping || this.pauses) break;
      const selection = this.model!.selection;
      const batch = this.inbox.claim({ ...selection, thinkingLevel: session.thinkingLevel ?? selection.thinkingLevel });
      if (!batch) break;
      const version = this.inputVersion;
      this.runId = batch.run.id;
      this.update({ error: null });
      let submitted = false;
      let staged: StagedHandoff | null = null;
      let outcome: PromptResult["outcome"] = "failed";
      try {
        // A changed system prompt is told with the batch, not swapped in (A56).
        const change = session.promptChange();
        const prepared = await this.inbox.prepare(batch, change);
        if (!prepared) { repository.releaseUnsubmitted(batch.run.id); continue; }
        const { xml, notices } = prepared;
        if (this.stopping || this.pauses || version !== this.inputVersion) { repository.releaseUnsubmitted(batch.run.id); continue; }
        this.stagedHandoff = null;
        if (prepared.hasExternalWork) this.consecutiveContinues = 0;
        else if (prepared.continueCount !== undefined) this.consecutiveContinues = prepared.continueCount;
        repository.submitted(batch.run.id); submitted = true; this.prompting = true;
        this.inbox.acknowledge(notices);
        if (change) session.promptTold(change);
        this.promptTask = session.prompt(xml);
        const result = await this.promptTask;
        outcome = result.outcome;
        staged = this.stagedHandoff;
        repository.finish(batch.run.id, result.outcome, result.outcome === "failed" ? "model_request_failed" : null);
        // Show the provider's reason (e.g. a 400 body) instead of a generic hint; one line, bounded.
        if (result.outcome === "failed") { const detail = result.error.replace(/\s+/g, " ").slice(0, 300); throw new RuntimeFault("model_request_failed", `Model request failed: ${detail}`, 502, { detail }); }
      } catch (error) {
        const run = repository.run(batch.run.id);
        if (run?.state === "claimed" || run?.state === "submitted") repository.finish(batch.run.id, submitted ? "unknown" : "failed", publicFault(error).code);
        throw error;
      } finally { this.prompting = false; this.promptTask = undefined; this.stagedHandoff = null; }
      this.runId = null;
      if (staged && outcome !== "failed") await this.performHandoff(staged);
      else if (!this.stopping && this.session && this.model && this.session.capabilities.backendKind !== this.targetBackend(this.model)) {
        await this.ensureSession();
      } else if (!this.stopping && this.session?.needsSegmentRotation && outcome !== "failed") {
        await this.rotateSessionSegment();
      }
      this.update({ status: "idle", activity: null });
    }
  }
  /** Rotates a compacted session onto a fresh lightweight segment file and rebuilds the live system prompt. */
  private async rotateSessionSegment(): Promise<void> {
    const old = this.session;
    if (!old?.rotateSegment) return;
    this.session = undefined;
    await old.dispose();
    await old.rotateSegment().catch(error => {
      console.error("[bot] session segment rotation failed after compaction", { botId: this.inbox.botId, error });
    });
    if (!this.stopping) await this.ensureSession();
  }
  /** Appends a compaction checkpoint, commits durable post-handoff notices in one SQLite transaction before
   * disposal, rotates the session onto a fresh segment file, then reopens on the fresh context stage (A99). */
  private async performHandoff(staged: StagedHandoff): Promise<void> {
    const tokensBefore = this.session?.context?.tokens ?? 0;
    const nextContinues = staged.continue ? this.consecutiveContinues + 1 : 0;
    this.consecutiveContinues = nextContinues;
    this.session?.handoff(staged.text, tokensBefore);
    this.onHandoffCommit?.(staged.continue, nextContinues);
    const old = this.session;
    this.session = undefined;
    await old?.dispose();
    await old?.rotateSegment?.().catch(error => {
      console.error("[bot] session segment rotation failed after handoff", { botId: this.inbox.botId, error });
    });
    console.log("[bot] context handoff completed", { botId: this.inbox.botId, tokensBefore, continued: staged.continue, continues: nextContinues });
    if (!this.stopping) await this.ensureSession();
  }
  /** Serialises session.configure between the pump and model changes. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const task = this.configuring.catch(() => {}).then(work);
    this.configuring = task;
    return task;
  }
  // Model/thinking changes queue behind start/stop and each other but not behind the running turn:
  // Pi 1.2.0 re-reads agent.state.model/thinkingLevel before every next request (AgentSession's prepareNextTurnWithContext),
  // and each request resolves its API key when it starts, so in-flight requests are unaffected.
  reconfigure(operation: () => Promise<void>): Promise<void> {
    const task = this.operations.catch(() => {}).then(async () => {
      if (this.stopping) throw new RuntimeFault("stopping", "Shutting down.");
      await operation();
    });
    this.operations = task;
    return task;
  }
  /** Start: pauses the pump and waits for it, then runs exclusively. */
  private async operation(operation: () => Promise<void>): Promise<void> {
    this.pauses++;
    const task = this.operations.catch(() => {}).then(async () => {
      if (this.stopping) throw new RuntimeFault("stopping", "Shutting down.");
      await this.pump;
      await operation();
    });
    this.operations = task;
    try { await task; } finally { this.pauses--; }
  }
  async changeModel(model: PreparedModel): Promise<PreparedModel> {
    try {
      return await this.exclusive(async () => {
        const targetBackend = this.targetBackend(model);
        if (!this.session || this.session.capabilities.backendKind !== targetBackend) {
          if (this.prompting) {
            // Different backend requested mid-turn: defer session recreation until the active turn finishes.
            this.model = model;
            this.update({ error: null });
            return this.model;
          }
          const previous = this.session;
          this.session = undefined;
          await previous?.dispose();
          const reference = this.inbox.reference(this.setup!.workspace.cwd);
          const created = await this.createSession(this.setup!, model, reference, phase => this.activity(phase), () => this.stagedHandoff !== null);
          this.session = created;
          const actual = created.thinkingLevel ?? model.selection.thinkingLevel;
          this.model = { ...model, selection: { ...model.selection, thinkingLevel: model.selection.thinkingLevel === "auto" ? "auto" : actual } };
          this.update({ status: "idle", activity: null, error: null });
          return this.model;
        }
        const actual = await this.session.configure(model.selection);
        this.model = { ...model, selection: { ...model.selection, thinkingLevel: model.selection.thinkingLevel === "auto" ? "auto" : actual } };
        // A running turn keeps its status; only clear a previous error.
        this.update(this.prompting ? { error: null } : { status: "idle", activity: null, error: null });
        return this.model;
      });
    } catch (error) {
      // configure restores the previous credentials when setModel rejects, so a running turn keeps
      // its old model; only an idle session is rebuilt from the saved selection.
      // The HTTP caller reports the failure; a running turn is not marked as failed by it.
      if (this.prompting) throw publicFault(error);
      await this.session?.dispose(); this.session = undefined;
      this.fail(error); throw publicFault(error);
    }
  }
  async abort(): Promise<void> { if (this.prompting) this.session?.requestAbort(); await this.promptTask; }
  async stop(): Promise<void> {
    this.stopping = true; this.inputVersion++; this.session?.requestAbort();
    await this.pump;
    await this.operations.catch(() => {});
    await this.onStop?.();
    await this.session?.dispose(); this.session = undefined;
    this.runId = null;
    this.update({ status: "stop", activity: null, error: null });
    this.stopping = false;
  }
}
