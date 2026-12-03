import { AsyncLocalStorage } from "node:async_hooks";
import type { CommandJobs } from "../../shared/jobs.js";
import type { SecretAccess } from "../../shared/secret.js";
import { bashTools } from "./bash.js";
import { fileTools, type FileToolsOptions } from "./files.js";
import {
  EnvironmentAnnouncer,
  type EnvironmentLookup,
  type WorkspaceCallContext,
  type WorkspaceTool,
  type WorkspaceToolResult,
} from "./workspace-types.js";

export type WorkspaceToolsOptions = FileToolsOptions;

export {
  EnvironmentAnnouncer,
  type EnvironmentLookup,
  type WorkspaceCallContext,
  type WorkspaceTool,
  type WorkspaceToolContext,
  type WorkspaceToolImage,
  type WorkspaceToolProgress,
  type WorkspaceToolResult,
} from "./workspace-types.js";

/** Engine-neutral `bash`, `bash_job`, `read`, `write`, and `edit` tools on a Bot's current `WorkEnvironment`
 * (A50, A98, A105), shared across Pi SDK and external CLI / MCP backends. Each call pins the environment it starts in,
 * normalizes platform paths, prepends `[env: <name> (<cwd>)]` when entering or switching environments, and masks any
 * secret values before returning results to the caller. */
export function workspaceTools(
  lookup: EnvironmentLookup,
  jobs: CommandJobs,
  secrets?: SecretAccess,
  announcer?: EnvironmentAnnouncer,
  options?: WorkspaceToolsOptions,
): WorkspaceTool[] {
  const pinned = new AsyncLocalStorage<WorkspaceCallContext>();
  const currentCall = (): WorkspaceCallContext => pinned.getStore() ?? { ...lookup(), toolCallId: null };
  const definitions: WorkspaceTool[] = [
    ...bashTools(currentCall, jobs, secrets),
    ...fileTools(currentCall, options),
  ];
  return definitions.map(definition =>
    wrapWorkspaceTool(definition, lookup, pinned, secrets, definition.name === "bash_job" ? undefined : announcer));
}

function wrapWorkspaceTool(
  definition: WorkspaceTool,
  lookup: EnvironmentLookup,
  pinned: AsyncLocalStorage<WorkspaceCallContext>,
  secrets?: SecretAccess,
  announcer?: EnvironmentAnnouncer,
): WorkspaceTool {
  return {
    ...definition,
    execute: async (rawArgs, context) => {
      const { env, name } = lookup();
      const params = rawArgs as { path?: unknown } | undefined;
      const args = env.normalize && params && typeof params === "object" && typeof params.path === "string"
        ? { ...params, path: env.normalize(params.path) }
        : rawArgs;
      const result = await pinned.run(
        { env, name, toolCallId: context.toolCallId || null },
        () => definition.execute(args, { ...context, cwd: env.cwd }),
      );
      const masked = maskResult(result, secrets);
      const key = `${name} (${env.cwd})`;
      return announcer?.mark(key) ? withEnvHeader(masked, `[env: ${key}]`) : masked;
    },
  };
}

function maskResult(result: WorkspaceToolResult, secrets?: SecretAccess): WorkspaceToolResult {
  const masker = secrets?.masker();
  if (!masker || masker.empty) return result;
  const text = masker.mask(result.text);
  const structuredContent = result.structuredContent !== undefined ? masker.maskDeep(result.structuredContent) : undefined;
  if (text === result.text && structuredContent === result.structuredContent) return result;
  return {
    ...result,
    text,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

function withEnvHeader(result: WorkspaceToolResult, header: string): WorkspaceToolResult {
  return {
    ...result,
    text: result.text ? `${header}\n${result.text}` : header,
  };
}
