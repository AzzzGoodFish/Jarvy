import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import type { CommandJobs } from "../../shared/jobs.js";
import type { SecretAccess } from "../../shared/secret.js";
import {
  EnvironmentAnnouncer,
  workspaceTools,
  type EnvironmentLookup,
  type WorkspaceTool,
  type WorkspaceToolsOptions,
} from "../tools/workspace.js";

export { EnvironmentAnnouncer };

/** Adapts Jarvy's engine-neutral workspace tools (`bash`, `bash_job`, `read`, `write`, `edit`) into Pi's
 * `ToolDefinition` shape, preserving streaming progress updates, image blocks, and structured outputs. */
export function environmentTools(
  lookup: EnvironmentLookup,
  jobs: CommandJobs,
  secrets?: SecretAccess,
  announcer?: EnvironmentAnnouncer,
  options?: WorkspaceToolsOptions,
): ToolDefinition[] {
  return workspaceTools(lookup, jobs, secrets, announcer, options).map(toPiTool);
}

function toPiTool(tool: WorkspaceTool): ToolDefinition {
  return {
    name: tool.name,
    label: tool.name,
    description: tool.description,
    ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
    ...(tool.promptGuidelines ? { promptGuidelines: [...tool.promptGuidelines] } : {}),
    parameters: Type.Unsafe(tool.parameters as TSchema),
    ...(tool.outputSchema !== undefined ? { outputSchema: Type.Unsafe(tool.outputSchema as TSchema) } : {}),
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    ...(tool.prepareArguments ? { prepareArguments: tool.prepareArguments } : {}),
    execute: async (
      toolCallId: string,
      args: unknown,
      signal: AbortSignal | undefined,
      onUpdate: ((partial: { content: { type: "text"; text: string }[]; details: unknown }) => void) | undefined,
      ctx: unknown,
    ) => {
      const result = await tool.execute(args, {
        toolCallId,
        signal,
        cwd: (ctx as { cwd?: string } | undefined)?.cwd,
        onProgress: onUpdate
          ? update => onUpdate({ content: [{ type: "text", text: update.text }], details: update.details })
          : undefined,
      });
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text", text: result.text },
        ...(result.images ?? []).map(image => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
      ];
      return {
        content,
        details: result.details,
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
        ...(result.isError ? { isError: true } : {}),
      };
    },
  } as unknown as ToolDefinition;
}
