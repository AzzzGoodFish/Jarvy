import type { Urgency } from "../../shared/delivery.js";
import type { ActivityCursor } from "../../shared/activity.js";
import { activityPage } from "./activity.js";
import { usageOverview } from "./usage.js";
import { dirname, join } from "node:path";
import { rm } from "node:fs/promises";
import type { Store } from "../../infra/storage/store.js";
import { AGENT_BOT_ID, type Bot as BotRecord } from "../../shared/models.js";
import type { Bot as BotView } from "../../../contract/bots.js";
import type { BotStatus } from "./contracts.js";
import { RuntimeFault, publicFault } from "../../shared/runtime.js";
import { runBounded } from "../../shared/shutdown.js";
import { ValidationError } from "../../shared/errors.js";
import { ChatError } from "../../shared/chat.js";
import type { ChatService } from "../chat/service.js";
import type { ChatFiles } from "../chat/files.js";
import type { CredentialCoordinator } from "../../infra/credentials/coordinator.js";
import type { SessionFactory } from "../../infra/pi/session.js";
import type { JarvyMcpBridge } from "../../infra/cli/mcp-bridge.js";
import type { ModelCatalog } from "../../infra/pi/catalog.js";
import { cleanBotCliSessions, createBotSession } from "./session-factory.js";
import type { CloudSync } from "../../infra/cloud/sync.js";
import { BotEnvironments, type Moved } from "./environments.js";
import { ComputePool } from "./compute-pool.js";
import { Computers } from "./computers.js";
import { SshMachines } from "./machines.js";
import { Devices } from "./devices.js";
import { resolveThinking } from "../../infra/pi/thinking.js";
import { Memory } from "./memory.js";
import { Bot } from "./bot.js";
import { Identity } from "./identity.js";
import { Model } from "./model.js";
import { Workspace } from "./workspace.js";
import { BotState } from "./state.js";
import { Tools } from "./tools.js";
import { AgentRuntime } from "./agent-runtime.js";
import { BotInbox } from "./inbox.js";
import { BotJobs } from "./jobs.js";
import { botPromptParts } from "./prompt.js";
import { builtinSkills, removeSkillCopies } from "../../infra/files/skills.js";
import type { Skill } from "../../shared/skill.js";
import type { RosterEntry } from "./roster.js";
import { LiveTurns } from "./live.js";
import { AgentOps } from "./agent.js";
import { plan, type Deliveries } from "../delivery/delivery.js";
import type { InboxEntry } from "../../infra/storage/inbox-repository.js";
import { welcomeLanguage, type BotChange } from "../../shared/agent.js";
import type { LiveChat } from "../../shared/live.js";
import type { EnvironmentFs } from "../../shared/env-files.js";
import type { PtyHandle, PtyOpenOptions, PtyShell } from "../../shared/terminal.js";
import type { SecretService } from "../secrets.js";
import type { ConnectorService } from "../connectors.js";
import type { TaskService } from "../tasks.js";
import type { Listening } from "../connection.js";
import { PublishedPorts } from "./ports.js";

export interface BotDependencies {
  store: Store; chats: ChatService; files: ChatFiles; credentials: CredentialCoordinator;
  /** The delivery module (A61): system notices to a Bot, such as a change to where it works. */
  deliveries: Deliveries;
  /** The owner's secrets (A52): each Bot's runs fill placeholders and mask values through it. */
  secrets: SecretService;
  /** External service connectors (A102): each Bot discovers and invokes granted connectors through the chat gateway. */
  connectors: ConnectorService;
  /** Scheduled tasks (A58): each Bot manages its own with the tasks tools. */
  tasks: TaskService;
  /** The model catalog (A49), for the models a session installs (A62). */
  catalog: ModelCatalog;
  /** Optional S3 cloud sync engine for direct compute-node workspace sync (A107, A108). */
  cloud?: CloudSync | null;
  changed: (botId: string) => void; factory?: SessionFactory; mcpBridge?: JarvyMcpBridge;
  /** Bots were created, renamed or deleted by the agent Bot (A48): the owner's page reloads them. */
  listChanged?: () => void;
  /** Where Jarvy listens, for the links of published ports (A74); null until it does. */
  listening?: () => Listening | null;
  /** A model reply's headers, for the subscription limits some carry (A94). */
  onReply?: (connectionId: string, provider: string, headers: Record<string, string>) => void;
  /** An environment was stopped, reset, switched or deleted: drop any interactive terminals on it (A103). */
  onEnvironmentClosed?: (environmentId: string) => void;
}
/** Service-level lifetime/lookup entry. Each Bot remains the complete business object. */
export class BotService {
  private readonly bots = new Map<string, Bot>();
  private readonly lives = new Map<string, LiveTurns>();
  private readonly jobs = new Map<string, BotJobs>();
  private readonly computers: Computers;
  private readonly compute: ComputePool;
  private readonly environments: BotEnvironments;
  /** The owner's SSH machines (A57). */
  readonly machines: SshMachines;
  /** Computers the desktop client connected (A96). */
  readonly devices: Devices;
  /** Ports Bots publish from their sandboxes (A74). */
  readonly ports: PublishedPorts;
  private closed = false;
  private started = false;
  /** What only the agent Bot does (A48). */
  readonly agent: AgentOps;
  /** The skills that ship with Jarvy, for the agent Bot (A55). */
  private readonly skills: readonly Skill[] = builtinSkills();
  constructor(private readonly deps: BotDependencies) {
    this.agent = new AgentOps(this, deps.store, deps.chats, deps.deliveries, this.skills);
    this.machines = new SshMachines(deps.store, deps.chats, () => this.listChanged());
    this.devices = new Devices(deps.store, () => this.listChanged());
    this.compute = new ComputePool({
      links: this.devices.deviceLinks,
      cloud: deps.cloud ?? null,
      botName: id => deps.store.bots.get(id)?.name ?? id.slice(0, 8),
      changed: () => this.listChanged(),
      onEnvironmentClosed: id => deps.onEnvironmentClosed?.(id),
      onConnected: (id, env) => this.bots.get(id)?.workspace.syncColdTempTo?.(env),
    });
    this.devices.setNodeOfflineHandler(id => this.compute.nodeDisconnected(id));
    this.computers = new Computers({ store: deps.store, compute: this.compute, changed: () => this.listChanged(), onEnvironmentClosed: id => deps.onEnvironmentClosed?.(id) });
    this.computers.adopt(deps.store.bots.list().map(record => record.id));
    this.ports = new PublishedPorts(deps.store, this.computers, () => deps.listening?.() ?? null);
    this.environments = new BotEnvironments(deps.store, this.computers, this.machines, this.devices);
  }
  listChanged() { this.deps.listChanged?.(); }
  get(id: string): Bot {
    if (this.closed) throw new RuntimeFault("stopping", "Shutting down.", 503);
    const record = this.deps.store.bots.get(id);
    if (!record) throw new RuntimeFault("bot_missing", "Bot not found", 404);
    let bot = this.bots.get(id);
    if (bot) return bot;
    const { store, chats, files, credentials } = this.deps, live = this.live(id), skills = id === AGENT_BOT_ID ? this.skills : [];
    // Skills are read with skills.read (A55): the copies earlier versions kept in the workspace go.
    if (skills.length) void removeSkillCopies(record.workspacePath, skills).catch(() => {});
    const jobs = new BotJobs(payload => {
      if (this.closed || !this.deps.store.bots.get(id)) return;
      const to = chats.member(id);
      if (to) this.deps.deliveries.notify({ to, kind: "job", reason: "finish", actorId: null, payloads: [payload] });
    });
    this.jobs.set(id, jobs);
    const workspace = new Workspace(
      record.workspacePath,
      () => this.environments.current(id, record.workspacePath),
      () => ({ kind: "computer" as const, cwd: this.environments.default(id, record.workspacePath).directory }),
      { isOwnSandbox: () => this.environments.isOwnSandbox(id), isOwnSandboxRunning: () => this.environments.isOwnSandboxRunning(id) },
    );
    let runtime!: AgentRuntime;
    const inbox = new BotInbox(id, store.runtime, chats, files, store.tasks, () => jobs.running(), () => runtime.contextUsage());
    runtime = new AgentRuntime(inbox, (setup, model, reference, activity, shouldEndTurn) =>
      createBotSession(model.backendKind, { store, bot: record, selection: model.selection, reference, credentials,
        tools: setup.tools, systemPrompt: () => botPromptParts(setup, skills, { codemode: !model.backendKind || model.backendKind === "pi", handoff: !model.backendKind || model.backendKind === "pi" }), onHistory: setup.onHistory, activity, live: event => live.event(event),
        environment: () => this.environments.current(id, record.workspacePath), environmentName: () => this.environments.here(id, record.workspacePath).name,
        isOwnSandboxRunning: () => this.environments.isOwnSandboxRunning(id), writeTempFile: (name, content, signal) => workspace.writeTempFile(name, content, signal),
        jobs, secrets: this.deps.secrets.forBot(id), catalog: this.deps.catalog, onReply: this.deps.onReply, shouldEndTurn,
        onCompacted: () => {
          chats.channels.clearNotesSeen(id);
          // What it was doing in its threads may be out of the conversation too: they come with its next batch (A73).
          const to = chats.member(id);
          if (to) this.deps.deliveries.notify({ to, kind: "followed", reason: "compaction", actorId: null, payloads: [null] });
        } }, { factory: this.deps.factory, mcpBridge: this.deps.mcpBridge }), () => this.stopBotJobs(id, jobs), (continued, continues) => {
          // Commit A67 + A73 + optional durable continue wake-up in one SQLite transaction before session disposal (A99).
          const to = chats.member(id), now = Date.now(), entries: InboxEntry[] = [];
          if (to) {
            for (const delivery of plan("followed", [{ member: to, reason: "handoff" }])) {
              entries.push({ delivery, chatId: null, messageId: null, actorId: null, payload: null, createdAt: now });
            }
            if (continued) {
              for (const delivery of plan("handoff", [{ member: to, reason: "continue" }])) {
                entries.push({ delivery, chatId: null, messageId: null, actorId: null, payload: { kind: "continue", continues }, createdAt: now });
              }
            }
          }
          store.chats.inbox.commitHandoff(id, entries);
        });
    const memory = new Memory(join(dirname(record.workspacePath), "history.db"));
    bot = new Bot(id, {
      identity: new Identity(id, store), model: new Model(id, store, resolveThinking),
      workspace, memory,
      tools: new Tools({ botId: id, chats, files, memory, workspace, asking: on => runtime.waitingForUser(on), roster: () => this.roster(),
        places: { list: () => this.environments.list(id, record.workspacePath), switch: environmentId => this.environments.switch(id, environmentId, record.workspacePath),
          summary: botId => this.environments.summary(botId), request: input => this.machines.prepareRequest(id, input), found: input => this.machines.find(id, input),
          address: environmentId => this.machines.located(environmentId),
          ...(id === AGENT_BOT_ID ? { waiting: (environmentId: string) => this.environments.enterTarget(id, environmentId),
            allow: (environmentId: string, once: boolean) => { this.environments.allow(id, environmentId, store.account.userMemberId(), once ? runtime.activeRunId ?? "no-run" : undefined); this.listChanged(); } } : {}) },
        secrets: {
          list: filter => this.deps.secrets.listFor(id, filter),
          prepare: (name, purpose, meta) => this.deps.secrets.prepareRequest(id, name, purpose, meta),
        },
        connectors: {
          list: query => this.deps.connectors.listFor(id, query),
          describe: (slug, toolName, query) => this.deps.connectors.describeFor(id, slug, toolName, query),
          prepare: (slugs, purpose) => this.deps.connectors.prepareRequest(id, slugs, purpose),
          call: (chatId, slug, toolName, args, ask, hasPerson, signal) =>
            this.deps.connectors.callTool(id, chatId, slug, toolName, args, ask, hasPerson, signal),
          batch: (chatId, slug, items, summary, ask, hasPerson, signal) =>
            this.deps.connectors.callBatch(id, chatId, slug, items, summary, ask, hasPerson, signal),
        },
        tasks: this.deps.tasks, ports: this.ports, handoff: runtime.handoffPort(),
        ...(id === AGENT_BOT_ID ? { agent: this.agent } : {}) }), agentRuntime: runtime,
      state: new BotState(() => {
        if (id === AGENT_BOT_ID && bot?.status().status !== "running" && this.environments.expireOnce(id)) this.listChanged();
        this.deps.changed(id);
      }),
    }, { deliver: async message => {
      const outgoing = await workspace.readOutgoing(message.attachments ?? [], chats.attachments, message.signal);
      try {
        message.signal?.throwIfAborted();
        return await chats.deliver(id, message.chatId, { content: message.content, attachmentIds: [], files: outgoing, source: message.source, clientMessageId: message.clientMessageId,
          ...(message.question ? { question: message.question } : {}), ...(message.alsoToChannel ? { alsoToChannel: true } : {}),
          ...(message.replyTo ? { replyTo: message.replyTo } : {}) });
      } catch (error) { await chats.attachments.discard(outgoing.map(file => file.id)); throw error; }
    } });
    this.bots.set(id, bot);
    return bot;
  }
  private details(record: BotRecord): BotView {
    const model = record.connectionId ? this.deps.store.connections.get(record.connectionId)?.models.find(model => model.id === record.modelId) : undefined;
    return { ...record, effectiveThinkingLevel: model ? resolveThinking(model, record.thinkingLevel) : null, agent: record.id === AGENT_BOT_ID,
      environment: this.environments.placement(record.id) };
  }
  owns(id: string) { return this.deps.store.bots.get(id) !== null; }
  /** The turn a Bot is running, live (A47); kept for a Bot whether or not it has started. */
  live(id: string): LiveTurns {
    if (!this.deps.store.bots.get(id)) throw new RuntimeFault("bot_missing", "Bot not found", 404);
    let live = this.lives.get(id);
    if (!live) { live = new LiveTurns(chatId => this.liveChat(id, chatId)); this.lives.set(id, live); }
    return live;
  }
  /** A chat as the Bot sees it, for the live turn: a DM is named after the other member. */
  private liveChat(botId: string, chatId: string): LiveChat | null {
    const chat = this.deps.chats.get(botId, chatId);
    if (!chat) return null;
    const other = chat.type === "dm" ? chat.memberIds.find(member => member !== botId) : undefined;
    return { id: chat.id, type: chat.type, title: other ? this.deps.chats.member(other)?.name ?? chat.title : chat.title };
  }
  list() { return this.deps.store.bots.list().map(record => this.details(record)); }
  /** A new Bot gets its own computer, which is its default (A68); the container is made in the background when Docker
   * is there. */
  create(name: string) {
    const record = this.deps.store.bots.create(name);
    this.computers.create(record.id);
    return this.details(record);
  }
  /** Grants or revokes an SSH machine or connected computer (A57, A96); revoking while the Bot is there sends it home. */
  grantMachine(id: string, machineId: string, granted: boolean) {
    if (this.deps.store.environments.get(machineId)?.kind === "device") return this.grantDevice(id, machineId, granted);
    this.machines.get(machineId); return this.grant(id, machineId, granted);
  }
  /** The same for a computer the desktop client connected (A96). */
  grantDevice(id: string, deviceId: string, granted: boolean) { this.devices.get(deviceId); return this.grant(id, deviceId, granted); }
  /** The owner lets the agent Bot into another Bot's sandbox, or takes it back (A93). */
  grantSandbox(id: string, sandboxId: string, granted: boolean) {
    const record = this.deps.store.environments.get(sandboxId);
    if (id !== AGENT_BOT_ID || record?.kind !== "computer" || record.botId === id || !this.deps.store.bots.get(record.botId ?? "")) throw new ChatError(404, "No such sandbox");
    return this.grant(id, sandboxId, granted);
  }
  /** The agent Bot's log (A93); other Bots have none. */
  agentActions(id: string, before: number | undefined, limit: number) {
    if (id !== AGENT_BOT_ID) throw new ChatError(404, "Only the agent Bot keeps a log");
    return this.deps.store.agent.actions(before, limit);
  }
  /** The owner deletes an SSH machine: Bots working there are back in their default, and told. */
  async removeMachine(machineId: string, force: boolean): Promise<void> {
    const name = this.machines.get(machineId).name, granted = this.machines.get(machineId).botIds;
    this.deps.onEnvironmentClosed?.(machineId);
    this.removed(name, granted, await this.machines.remove(machineId, force));
  }
  /** The owner unpairs a computer (A96), the same way. */
  removeDevice(deviceId: string): void {
    const { name, botIds } = this.devices.get(deviceId);
    this.deps.onEnvironmentClosed?.(deviceId);
    this.removed(name, botIds, this.devices.remove(deviceId));
  }
  /** Checks whether an environment is reachable for file browsing and returns a cache signature (A104). */
  verifyFsReady(environmentId: string): string {
    const record = this.deps.store.environments.get(environmentId);
    if (!record) throw new ChatError(404, "No work environment with this id");
    if (record.kind === "computer") return `computer:${this.computers.verifyRunning(record)}`;
    if (record.kind === "device") { this.devices.verifyOnline(record.id); return `device:${record.directory ?? ""}:${record.spec.home ?? ""}:${record.spec.platform ?? ""}`; }
    if (record.kind === "ssh") return `ssh:${record.directory ?? ""}:${record.spec.home ?? ""}:${record.spec.host ?? ""}:${record.spec.port ?? ""}:${record.spec.user ?? ""}`;
    throw new ChatError(400, "File browsing is not supported for this environment kind");
  }
  /** Opens a dedicated file-browser `EnvironmentFs` for any registered environment (A104). */
  async openFs(environmentId: string): Promise<EnvironmentFs> {
    const record = this.deps.store.environments.get(environmentId);
    if (!record) throw new ChatError(404, "No work environment with this id");
    if (record.kind === "computer") return this.computers.openFs(record);
    if (record.kind === "ssh") return this.machines.openFs(record);
    if (record.kind === "device") return this.devices.openFs(record);
    throw new ChatError(400, "File browsing is not supported for this environment kind");
  }
  /** Opens an interactive PTY in any registered environment (Bot sandbox, SSH machine, or connected computer, A103). */
  async openPty(environmentId: string, options: PtyOpenOptions): Promise<{ pty: PtyHandle; cwd: string; shell?: PtyShell }> {
    const record = this.deps.store.environments.get(environmentId);
    if (!record) throw new ChatError(404, "No work environment with this id");
    if (record.kind === "computer") return this.computers.openPty(record, options);
    if (record.kind === "ssh") return this.machines.openPty(record, options);
    if (record.kind === "device") return this.devices.openPty(record, options);
    throw new ChatError(400, "Interactive terminals are not supported for this environment kind", "terminal_unsupported");
  }
  private removed(name: string, granted: string[], moved: string[]): void {
    for (const id of new Set([...granted, ...moved])) {
      if (!this.deps.store.bots.get(id)) continue;
      const changes: BotChange[] = [{ what: "access", value: `${name}: removed` }];
      if (moved.includes(id)) { const to = this.environments.here(id, this.record(id).workspacePath); changes.push({ what: "environment", value: `${to.name}, in ${to.directory}` }); }
      this.tellOwner(id, changes, moved.includes(id));
    }
  }
  private grant(id: string, environmentId: string, granted: boolean) {
    const { changed, moved, name } = this.environments.grant(id, environmentId, granted, this.deps.store.account.userMemberId(), this.record(id).workspacePath);
    const changes: BotChange[] = changed ? [{ what: "access", value: `${name}: ${granted ? "you may switch to it" : "taken back"}` }] : [];
    if (moved) changes.push({ what: "environment", value: where(moved) });
    if (changes.length) this.tellOwner(id, changes, !!moved);
    if (changed) this.listChanged();
    return this.describe(id);
  }
  /** Tells a Bot what its owner changed about where it works (A41, A50), as system notices (A61). A move of a Bot that
   * is running interrupts its turn, as an @-mention does, so it doesn't go on in the old place; a Bot not running, or a
   * change of access alone, is told with its next batch. */
  private tellOwner(id: string, changes: readonly BotChange[], move: boolean) {
    // A Bot still being set up (no model yet, its first-setup card) has nothing to be told.
    if (!this.record(id).connectionId) return;
    const to = this.deps.chats.member(id);
    if (!to) return;
    const reason = move && this.bots.get(id)?.status().status === "running" ? "move" : "owner";
    this.deps.deliveries.notify({ to, kind: "change", reason, actorId: this.deps.store.account.userMemberId(), payloads: changes });
  }
  private record(id: string): BotRecord {
    const record = this.deps.store.bots.get(id);
    if (!record) throw new RuntimeFault("bot_missing", "Bot not found", 404);
    return record;
  }
  /** Starting (or resetting, which starts afresh, or restarting, which a VM's new size needs) returns at once: the
   * Bot's state follows as it changes. */
  async computer(id: string, action: "start" | "stop" | "reset" | "restart") {
    this.describe(id);
    if (action === "stop" || action === "restart") await this.computers.stop(id);
    if (action !== "stop") {
      // What ran there is gone, and so are the links to it.
      if (action === "reset") { await this.computers.reset(id); this.ports.unpublishAll(id); }
      void this.computers.ensure(id).catch(() => {});
    }
    return this.describe(id);
  }
  /** Makes the sandbox a container or a VM (A85) and starts the new one; what ran there is gone, and so are the links
   * to it. */
  async setComputerType(id: string, type: unknown) {
    this.describe(id);
    if (type !== "container" && type !== "vm") throw new ValidationError("type is container or vm", "type_invalid");
    await this.computers.setType(id, type);
    this.ports.unpublishAll(id);
    void this.computers.ensure(id).catch(() => {});
    return this.describe(id);
  }
  /** Whether VM sandboxes can be used here (A85), as last checked; asking the first time, or `again`, starts a check,
   * `checking` until it is done. */
  vmSupport(again = false) { void this.computers.checkVms(again).catch(() => {}); return this.computers.vmSupport; }
  /** What the sandbox may use at most (A75); returns the Bot with them. */
  async setComputerLimits(id: string, limits: { memory: unknown; cpus: unknown }) {
    this.describe(id);
    await this.computers.setLimits(id, limits);
    return this.describe(id);
  }
  /** Sets or clears a container sandbox's preferred remote compute node (A109). */
  async setComputerNode(id: string, deviceId: unknown) {
    this.describe(id);
    if (deviceId !== null && typeof deviceId !== "string") throw new ValidationError("deviceId must be a string or null");
    await this.computers.setComputeNode(id, deviceId && deviceId.trim() ? deviceId.trim() : null);
    return this.describe(id);
  }
  /** Flushes workspace to S3 and reclaims a Bot's remote ephemeral sandbox slot (A109). */
  async reclaimComputer(id: string) {
    this.describe(id);
    await this.computers.reclaim(id);
    this.ports.unpublishAll(id);
    return this.describe(id);
  }
  /** What the sandbox uses now, and this machine's size. */
  computerResources(id: string) { this.describe(id); return this.computers.resources(id); }
  describe(id: string) { return this.details(this.record(id)); }
  runs(id: string) { this.describe(id); return this.deps.store.runtime.runs(id); }
  activity(id: string, before?: ActivityCursor, limit = 40) {
    const bot = this.get(id);
    const messages = this.deps.chats.sentActivity(this.deps.store.account.userMemberId(), id, before, limit + 1);
    return activityPage(messages, bot.memory.timeline(before, limit + 1), limit);
  }
  activityMessage(id: string, messageId: string) {
    this.describe(id);
    const actor = this.deps.store.account.userMemberId();
    const message = this.deps.chats.message(actor, messageId);
    if (!message || message.sender.id !== id) throw new RuntimeFault("message_missing", "Message not found", 404);
    const chat = this.deps.chats.get(actor, message.chatId)!;
    return { message, chat: { id: chat.id, title: chat.title } };
  }
  memory(id: string) { return this.get(id).memory; }
  /** Usage across every Bot since a time (A81), from each one's History. */
  usage(since: number) { return usageOverview(since, this.deps.store.bots.list().map(record => [record.id, this.memory(record.id).usage(since)] as const)); }
  processHints() { return [...this.bots.values()].flatMap(bot => { const info = bot.agentRuntime.processInfo(); return info ? [info] : []; }); }
  /** A delivery reached a Bot (A41); the Bot responds to its urgency. */
  deliver(id: string, urgency: Urgency): void {
    if (this.closed || !this.deps.store.bots.get(id)) return;
    const bot = this.get(id);
    void bot.deliver(urgency).catch(error => {
      const fault = publicFault(error);
      bot.state.update({ ...bot.status(), error: { code: fault.code, message: fault.message, ...(fault.params ? { params: fault.params } : {}) } });
      console.error("[bot] delivery failed", { botId: id, code: fault.code });
    });
  }
  /** Picks up what is still waiting for a Bot (after a failure, a new model, or a restart), if anything. */
  resume(id: string): void {
    const waiting = this.deps.store.runtime.waitingBots(this.deps.store.account.userMemberId()).find(item => item.botId === id);
    if (waiting) this.deliver(id, waiting.urgency);
  }
  retry(id: string): void { this.resume(id); }
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.computers.start();
    for (const { botId, urgency } of this.deps.store.runtime.waitingBots(this.deps.store.account.userMemberId())) this.deliver(botId, urgency);
  }
  /** Every Bot's run state, for `bots.list` (A43). A Bot not loaded in this process is stopped. */
  roster(): RosterEntry[] {
    const { store } = this.deps;
    return store.bots.list().map(record => {
      const bot = this.bots.get(record.id), runId = bot?.agentRuntime.activeRunId ?? null;
      const status = bot?.status() ?? { status: "stop", activity: null, context: null, error: null };
      return { id: record.id, name: record.name, agent: record.id === AGENT_BOT_ID, status,
        runChatIds: status.status === "running" && runId ? store.runtime.inputs(runId).map(input => input.chatId) : [],
        errorCode: store.runtime.latestErrorCode(record.id) };
    });
  }
  status(id: string): BotStatus & { botId: string; runId: string | null } {
    if (!this.deps.store.bots.get(id)) throw new RuntimeFault("bot_missing", "Bot not found", 404);
    const bot = this.bots.get(id);
    return { ...(bot?.status() ?? { status: "stop", activity: null, context: null, error: null }), botId: id, runId: bot?.agentRuntime.activeRunId ?? null };
  }
  /** `language` is the browser's interface language: the agent Bot's first model asks it to welcome the owner in it (A48). */
  async selectModel(id: string, input: Record<string, unknown>) {
    const selection = this.deps.store.bots.validateSelection(id, input);
    if (!selection) throw new RuntimeFault("bot_missing", "Bot not found", 404);
    await this.get(id).changeModel(selection);
    this.resume(id);
    if (id === AGENT_BOT_ID) this.agent.onboard(welcomeLanguage(input.language));
    return this.deps.store.bots.get(id)!;
  }
  connectionChanged(connectionId: string) {
    for (const bot of this.deps.store.bots.list()) if (bot.connectionId === connectionId) this.resume(bot.id);
  }
  /** Stops loaded Bots whose model or connection was removed and refreshes the Bot list (A119). */
  async modelsCleared(botIds: readonly string[]): Promise<void> {
    if (!botIds.length) return;
    await Promise.all(botIds.flatMap(id => { const bot = this.bots.get(id); return bot ? [bot.stop()] : []; }));
    this.listChanged();
  }
  /** A deleted chat ends the turns handling it; `except` is the agent Bot that deleted it from inside its turn. */
  async chatDeleted(chatId: string, except?: string): Promise<void> {
    for (const [id, bot] of this.bots) {
      if (id === except) continue;
      const runId = bot.agentRuntime.activeRunId;
      if (runId && this.deps.store.runtime.inputs(runId).some(input => input.chatId === chatId)) await bot.abort();
    }
  }
  /** Deletes a Bot: stop it, drop its data, keep its messages. `keepFiles` leaves the workspace (and
   * the History database) on disk, since it may hold work worth keeping. */
  async delete(id: string, keepFiles: boolean): Promise<void> {
    if (id === AGENT_BOT_ID) throw new RuntimeFault("agent_undeletable", "The agent Bot can't be deleted", 409);
    const bot = this.get(id), workspacePath = bot.workspace.location().cwd;
    await bot.stop();
    this.bots.delete(id);
    this.jobs.delete(id);
    this.lives.get(id)?.close(); this.lives.delete(id);
    await this.environments.release(id, keepFiles);
    await this.environments.releaseComputer(id);
    if (!this.deps.store.bots.delete(id)) throw new RuntimeFault("bot_missing", "Bot not found", 404);
    this.ports.changed();
    // Its DMs went with it, and the files of their messages go now (A66).
    await this.deps.chats.attachments.clean();
    if (!keepFiles) {
      await cleanBotCliSessions(workspacePath);
      await rm(dirname(workspacePath), { recursive: true, force: true });
    }
  }
  private async stopBotJobs(id: string, jobs: BotJobs): Promise<void> {
    const shutdown = this.closed;
    const stopped = await jobs.stopAll(shutdown ? "Stopped because the server restarted" : undefined);
    if (!shutdown || !stopped.length || !this.deps.store.bots.get(id)) return;
    const to = this.deps.chats.member(id);
    if (to) this.deps.deliveries.notify({ to, kind: "job", reason: "shutdown", actorId: null, payloads: stopped });
  }
  async close(options?: { botTimeoutMs?: number; envTimeoutMs?: number; log?: (msg: string) => void }): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const log = options?.log ?? (msg => console.warn(msg));
    const botMs = options?.botTimeoutMs ?? 5_000;
    const envMs = options?.envTimeoutMs ?? 3_000;
    await Promise.all([...this.bots.entries()].map(([id, bot]) => runBounded(`bot.stop(${id.slice(0, 8)})`, botMs, () => bot.stop(), log)));
    for (const live of this.lives.values()) live.close();
    await runBounded("compute.close", envMs, () => this.compute.close(), log);
    await runBounded("environments.close", envMs, () => this.environments.close(), log);
    this.devices.close();
  }
}

/** Where a move took the Bot, in the words it is told. */
const where = (moved: Moved) => `${moved.to.name}, in ${moved.to.directory}`;
