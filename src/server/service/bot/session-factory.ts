import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CLI_PROVIDERS } from "../../shared/cli-providers.js";
import { RuntimeFault } from "../../shared/runtime.js";
import type { BotSession } from "../../shared/session.js";
import { cliDriverByBackendKind, cliDriverById } from "../../infra/cli/registry.js";
import type { JarvyMcpBridge } from "../../infra/cli/mcp-bridge.js";
import { CliSession } from "../../infra/cli/session.js";
import { PiSession, type SessionFactory, type SessionOptions } from "../../infra/pi/session.js";

/** Dispatches session creation to either Pi SDK (`PiSession`) or a registered CLI driver (`CliSession`),
 * keeping `BotService` agnostic of backend-specific wiring. */
export async function createBotSession(
  backendKind: string | undefined,
  options: SessionOptions,
  overrides: { factory?: SessionFactory; mcpBridge?: JarvyMcpBridge },
): Promise<BotSession> {
  if (overrides.factory) return overrides.factory(options);
  if (!backendKind || backendKind === "pi") return PiSession.create(options);

  const driver = cliDriverByBackendKind(backendKind);
  if (!driver) throw new RuntimeFault("runtime_failed", `Unsupported model backend: ${backendKind}`, 500);
  if (!overrides.mcpBridge) throw new RuntimeFault("runtime_failed", "MCP bridge is not configured for CLI sessions.", 500);

  return CliSession.create({
    store: options.store,
    bot: options.bot,
    selection: options.selection,
    driver,
    bridge: overrides.mcpBridge,
    tools: options.tools,
    systemPrompt: options.systemPrompt,
    onHistory: options.onHistory,
    activity: options.activity,
    live: options.live,
    environment: options.environment,
    environmentName: options.environmentName,
    isOwnSandboxRunning: options.isOwnSandboxRunning,
    writeTempFile: options.writeTempFile,
    jobs: options.jobs,
    secrets: options.secrets,
  });
}

/** Best-effort cleanup of persisted external CLI conversations when a Bot is permanently deleted. */
export async function cleanBotCliSessions(workspacePath: string): Promise<void> {
  const agentRoot = join(dirname(workspacePath), "agent");
  await Promise.all(CLI_PROVIDERS.map(async spec => {
    const driver = cliDriverById(spec.id);
    if (!driver?.cleanConversation) return;
    try {
      const raw = await readFile(join(agentRoot, `cli-${spec.id}`, "session.json"), "utf8");
      const parsed = JSON.parse(raw) as { conversationId?: unknown };
      if (typeof parsed.conversationId === "string" && parsed.conversationId) {
        await driver.cleanConversation(parsed.conversationId);
      }
    } catch { /* no persisted conversation for this CLI driver */ }
  }));
}
