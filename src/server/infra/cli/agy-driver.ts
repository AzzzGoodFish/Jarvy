import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CliBackendStatus, ConfiguredModel, QuotaWindow } from "../../../contract/models.js";
import type { CliDriver, CliQuotaReading, CliSpawnParams, CliSpawnSpec, CliStreamEvent, CliUsage } from "./driver.js";

const AGENT_NAME = "jarvy-bot";
const DEFAULT_GOGC = "20";
const DEFAULT_GOMEMLIMIT = "96MiB";
const PROBE_TIMEOUT_MS = 15_000;
const USAGE_TIMEOUT_MS = 25_000;

const LOCKED_HOST_TOOLS = [
  "command(*)",
  "read_file(*)",
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "download_url(*)",
  "list_resources",
  "read_resource",
  "manage_task",
];

function agyBinary(): string {
  return process.env.JARVY_AGY_BIN?.trim() || "agy";
}

function cliEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    // Systemd units often omit `$HOME`, which breaks Go's `os.UserHomeDir()`; fall back to Node's `/etc/passwd` lookup.
    HOME: process.env.HOME?.trim() || homedir(),
    GOGC: process.env.JARVY_CLI_GOGC?.trim() || DEFAULT_GOGC,
    GOMEMLIMIT: process.env.JARVY_CLI_GOMEMLIMIT?.trim() || DEFAULT_GOMEMLIMIT,
  };
}

/** Extracts a concise, human-readable single-line reason from verbose CLI/Go stack traces. */
export function summarizeCliError(raw: string): string {
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const preferred = lines.find(line => /^Failed to start:/i.test(line))
    ?? lines.find(line => /^Error:/i.test(line))
    ?? lines[lines.length - 1]
    ?? raw.trim();
  const compact = preferred.replace(/\s+/g, " ").trim();
  return compact.length > 240 ? `${compact.slice(0, 239)}…` : compact;
}

function runCommand(command: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env: cliEnv(), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, signal }, (error, stdout, stderr) => {
      if (error) {
        const msg = stderr?.trim() || stdout?.trim() || error.message;
        reject(Object.assign(new Error(msg), { code: (error as NodeJS.ErrnoException).code, stderr, stdout }));
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

export function estimateAgyContextWindow(modelId: string): number {
  const lower = modelId.toLowerCase();
  if (lower.includes("claude") || lower.includes("gpt")) return 200_000;
  return 1_000_000;
}

type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/;
const DISPLAY_EFFORT_RE = /\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i;

/** Parses `agy models` output (`slug\tDisplay Name`) into Jarvy `ConfiguredModel[]`, folding multi-effort
 * variants (e.g. `gemini-4-neon-{low,medium,high,xhigh}`) into a single model with `thinkingLevelMap`. */
export function parseAgyModels(stdout: string): ConfiguredModel[] {
  const rawEntries: Array<{ slug: string; name: string }> = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/);
    const slug = parts[0]?.trim() ?? "";
    if (!slug || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(slug) || slug.toLowerCase() === "id" || slug.toLowerCase() === "model") continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    rawEntries.push({ slug, name: parts[1]?.trim() || slug });
  }

  const groups = new Map<string, { baseName: string; variants: Map<EffortLevel, string> }>();
  for (const entry of rawEntries) {
    const match = EFFORT_SUFFIX_RE.exec(entry.slug);
    if (!match) continue;
    const baseId = match[1]!;
    const effort = match[2] as EffortLevel;
    let group = groups.get(baseId);
    if (!group) {
      const stripped = entry.name.replace(DISPLAY_EFFORT_RE, "").trim();
      group = { baseName: stripped || baseId, variants: new Map() };
      groups.set(baseId, group);
    }
    group.variants.set(effort, entry.slug);
  }

  const models: ConfiguredModel[] = [];
  const emittedBases = new Set<string>();
  for (const entry of rawEntries) {
    const match = EFFORT_SUFFIX_RE.exec(entry.slug);
    const baseId = match?.[1];
    const group = baseId ? groups.get(baseId) : undefined;
    if (baseId && group && group.variants.size >= 2) {
      if (emittedBases.has(baseId)) continue;
      emittedBases.add(baseId);
      const thinkingLevelMap: Record<string, string | null> = {
        off: null,
        minimal: null,
        low: group.variants.get("low") ?? null,
        medium: group.variants.get("medium") ?? null,
        high: group.variants.get("high") ?? null,
        xhigh: group.variants.get("xhigh") ?? null,
        max: group.variants.get("max") ?? null,
      };
      models.push({
        id: baseId,
        name: group.baseName,
        api: "cli-antigravity",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: estimateAgyContextWindow(baseId),
        maxTokens: 65_536,
        thinkingFormat: "",
        thinkingLevelMap,
        compat: {},
        cost: null,
      });
      continue;
    }

    models.push({
      id: entry.slug,
      name: entry.name,
      api: "cli-antigravity",
      reasoning: false,
      input: ["text", "image"],
      contextWindow: estimateAgyContextWindow(entry.slug),
      maxTokens: 65_536,
      thinkingFormat: "",
      thinkingLevelMap: {},
      compat: {},
      cost: null,
    });
  }
  return models;
}

/** Parses `agy -p /usage` TSV output (`PoolName\tWindowName\tPercent\tResetISO`) into Jarvy `QuotaWindow[]`. */
export function parseAgyUsage(stdout: string): CliQuotaReading {
  const windows: QuotaWindow[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const poolName = parts[0]?.trim() ?? "";
    const windowLabel = parts[1]?.trim() ?? "";
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(parts[2] ?? "");
    if (!poolName || !pctMatch) continue;
    const remaining = Math.max(0, Math.min(1, Number(pctMatch[1]) / 100));
    const resetIso = parts[3]?.trim();
    const resetsAt = resetIso && !Number.isNaN(Date.parse(resetIso)) ? Date.parse(resetIso) : undefined;
    const lower = windowLabel.toLowerCase();
    let window: QuotaWindow;
    if (lower.includes("five hour") || lower.includes("5 hour") || lower.includes("5h")) {
      window = { kind: "hours", hours: 5, name: poolName, remaining, ...(resetsAt ? { resetsAt } : {}) };
    } else if (lower.includes("week")) {
      window = { kind: "week", name: poolName, remaining, ...(resetsAt ? { resetsAt } : {}) };
    } else if (lower.includes("day") || lower.includes("daily") || lower.includes("24")) {
      window = { kind: "day", name: poolName, remaining, ...(resetsAt ? { resetsAt } : {}) };
    } else if (lower.includes("month")) {
      window = { kind: "month", name: poolName, remaining, ...(resetsAt ? { resetsAt } : {}) };
    } else {
      window = { kind: "pool", name: windowLabel ? `${poolName} · ${windowLabel}` : poolName, remaining, ...(resetsAt ? { resetsAt } : {}) };
    }
    windows.push(window);
  }
  return { windows };
}

function parseUsageObject(raw: unknown): CliUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const num = (key: string) => typeof u[key] === "number" && Number.isFinite(u[key]) ? u[key] as number : undefined;
  const inputTokens = num("input_tokens");
  const outputTokens = num("output_tokens");
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(num("thinking_tokens") !== undefined ? { thinkingTokens: num("thinking_tokens") } : {}),
    ...(num("cache_read_tokens") !== undefined ? { cacheReadTokens: num("cache_read_tokens") } : {}),
    ...(num("total_tokens") !== undefined ? { totalTokens: num("total_tokens") } : {}),
  };
}

/** Parses one NDJSON line emitted by `agy --output-format stream-json`. */
export function parseAgyOutputLine(line: string): CliStreamEvent[] {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return [];
  let msg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    msg = parsed as Record<string, unknown>;
  } catch {
    return [];
  }

  const event = msg.event;
  if (event === "init") {
    const conversationId = typeof msg.conversation_id === "string" ? msg.conversation_id : "";
    const init = msg.init as { model?: unknown } | undefined;
    if (!conversationId) return [];
    return [{ type: "init", conversationId, ...(typeof init?.model === "string" ? { model: init.model } : {}) }];
  }

  if (event === "step_update") {
    const body = (msg.step_update && typeof msg.step_update === "object" && !Array.isArray(msg.step_update)
      ? msg.step_update : msg) as Record<string, unknown>;
    const stepIndex = typeof body.step_index === "number" ? body.step_index : 0;
    const stepType = body.step_type;
    const out: CliStreamEvent[] = [];
    if (stepType === "agent_response") {
      if (typeof body.text_delta === "string" && body.text_delta.length > 0) {
        out.push({ type: "text_delta", stepIndex, delta: body.text_delta });
      }
      if (typeof body.thinking_delta === "string" && body.thinking_delta.length > 0) {
        out.push({ type: "thinking_delta", stepIndex, delta: body.thinking_delta });
      }
    }
    const usage = parseUsageObject(body.usage);
    if (usage) out.push({ type: "usage", stepIndex, usage });
    return out;
  }

  if (event === "result") {
    const body = (msg.result && typeof msg.result === "object" && !Array.isArray(msg.result)
      ? msg.result : msg) as Record<string, unknown>;
    const rawStatus = typeof body.status === "string" ? body.status.toUpperCase() : "";
    const status: "completed" | "interrupted" | "failed" = rawStatus === "SUCCESS"
      ? "completed"
      : (rawStatus === "CANCELED" || rawStatus === "CANCELLED" || rawStatus === "INTERRUPTED")
        ? "interrupted"
        : "failed";
    const usage = parseUsageObject(body.usage);
    const convId = typeof msg.conversation_id === "string"
      ? msg.conversation_id
      : typeof body.conversation_id === "string" ? body.conversation_id : undefined;
    return [{
      type: "result",
      ...(convId ? { conversationId: convId } : {}),
      status,
      ...(typeof body.response === "string" ? { response: body.response } : {}),
      ...(typeof body.error === "string" ? { error: body.error } : {}),
      ...(usage ? { usage } : {}),
    }];
  }

  return [];
}

const DEFAULT_EAGER_TOOLS = ["chat", "bash", "bash_job", "read", "write", "edit"];

/** Renders workspace-scoped `.agents/mcp_config.json` attaching Jarvy's loopback MCP bridge with every tool marked
 * `eager: true` so `agy` registers native schemas upfront instead of pointing the sandboxed Bot at host schema files. */
export function buildAgyMcpConfig(mcpUrl: string, toolNames: readonly string[] = DEFAULT_EAGER_TOOLS): string {
  const safeUrl = mcpUrl.replace(/[\r\n]/g, "");
  const names = toolNames.length ? toolNames : DEFAULT_EAGER_TOOLS;
  const tools: Record<string, { eager: boolean }> = {};
  for (const name of names) tools[name] = { eager: true };
  return `${JSON.stringify({
    mcpServers: {
      jarvy: {
        serverUrl: safeUrl,
        timeoutSeconds: 600,
        tools,
      },
    },
  }, null, 2)}\n`;
}

/** Renders the isolated `.agents/agents/jarvy-bot.md` definition with built-in tools stripped (`tools: []`).
 * Jarvy's loopback MCP server is attached via `.agents/mcp_config.json` so all tools load eagerly. */
export function buildAgyAgentMarkdown(_mcpUrl: string, systemPrompt: string): string {
  return [
    "---",
    `name: ${AGENT_NAME}`,
    "description: Jarvy managed Bot agent",
    "tools: []",
    "mainAgent: true",
    "subagent: false",
    "---",
    "",
    systemPrompt.trim(),
    "",
  ].join("\n");
}

/** Builds session-only `--settings` JSON that hard-denies all host tools and allows only `mcp(jarvy/*)`. */
export function buildAgyLockdownSettings(): string {
  return JSON.stringify({
    toolPermission: "request-review",
    disableSlashCommands: true,
    allowNonWorkspaceAccess: false,
    permissions: {
      deny: LOCKED_HOST_TOOLS,
      allow: ["mcp(jarvy/*)"],
    },
  });
}

/** Official Antigravity CLI (`agy`) driver implementing Jarvy's pluggable `CliDriver` contract. */
export class AgyDriver implements CliDriver {
  readonly id = "antigravity-cli";
  readonly backendKind = "cli:agy";
  get binary(): string { return agyBinary(); }

  async probe(signal?: AbortSignal): Promise<CliBackendStatus> {
    const bin = this.binary;
    let version: string | undefined;
    try {
      const res = await runCommand(bin, ["--version"], PROBE_TIMEOUT_MS, signal);
      version = (res.stdout.trim() || res.stderr.trim()).split(/\r?\n/)[0]?.trim();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return { available: false, authenticated: false, binary: bin, detail: `CLI binary "${bin}" not found in PATH.` };
      }
      return { available: false, authenticated: false, binary: bin, detail: summarizeCliError(error instanceof Error ? error.message : String(error)) };
    }

    try {
      const models = await this.listModels(signal);
      return {
        available: true,
        authenticated: models.length > 0,
        binary: bin,
        version,
        ...(models.length === 0 ? { detail: "No models returned; run `agy login` on the server." } : {}),
      };
    } catch (error) {
      return {
        available: true,
        authenticated: false,
        binary: bin,
        version,
        detail: summarizeCliError(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async listModels(signal?: AbortSignal): Promise<ConfiguredModel[]> {
    const { stdout } = await runCommand(this.binary, ["models"], PROBE_TIMEOUT_MS, signal);
    return parseAgyModels(stdout);
  }

  async checkQuota(signal?: AbortSignal): Promise<CliQuotaReading> {
    const { stdout } = await runCommand(this.binary, ["-p", "/usage"], USAGE_TIMEOUT_MS, signal);
    const parsed = parseAgyUsage(stdout);
    if (!parsed.windows.length) throw new Error("Unable to read Antigravity CLI usage quota");
    return parsed;
  }

  async prepareSpawn(params: CliSpawnParams): Promise<CliSpawnSpec> {
    const isolatedRoot = join(params.agentDir, "workspace");
    // `.git` marker enables workspace-scoped `.agents/agents/` discovery inside this Bot-private directory.
    await mkdir(join(isolatedRoot, ".git"), { recursive: true, mode: 0o700 });
    await mkdir(join(isolatedRoot, ".agents", "agents"), { recursive: true, mode: 0o700 });
    await writeFile(
      join(isolatedRoot, ".agents", "mcp_config.json"),
      buildAgyMcpConfig(params.mcpUrl, params.toolNames),
      { mode: 0o600 },
    );
    await writeFile(
      join(isolatedRoot, ".agents", "agents", `${AGENT_NAME}.md`),
      buildAgyAgentMarkdown(params.mcpUrl, params.systemPrompt),
      { mode: 0o600 },
    );

    const args = [
      "--agent", AGENT_NAME,
      "--model", params.modelId,
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--disable-slash-commands",
      "--settings", buildAgyLockdownSettings(),
      ...(params.conversationId ? ["--conversation", params.conversationId] : []),
    ];

    return {
      command: this.binary,
      args,
      cwd: isolatedRoot,
      env: cliEnv(),
    };
  }

  formatUserMessage(text: string): string {
    return `${JSON.stringify({ event: "user", message: { content: text } })}\n`;
  }

  parseOutputLine(line: string): CliStreamEvent[] {
    return parseAgyOutputLine(line);
  }

  async cleanConversation(conversationId: string): Promise<void> {
    if (!conversationId) return;
    await runCommand(this.binary, ["conversations", "clean", conversationId, "--yes"], PROBE_TIMEOUT_MS).catch(() => {});
  }
}
