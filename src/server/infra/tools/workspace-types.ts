import type { WorkEnvironment } from "../../shared/environment.js";

export interface WorkspaceCallContext {
  env: WorkEnvironment;
  name: string;
  toolCallId: string | null;
}

export type EnvironmentLookup = () => { env: WorkEnvironment; name: string };

/** Tracks which work environment has already been announced in the current turn (A105): the first workspace tool call
 * (`bash`, `read`, `write`, `edit`) in a turn — or after switching environments — prepends `[env: <name> (<cwd>)]`. */
export class EnvironmentAnnouncer {
  private last: string | null = null;
  mark(key: string): boolean {
    if (this.last === key) return false;
    this.last = key;
    return true;
  }
  reset(): void { this.last = null; }
}

export interface WorkspaceToolProgress {
  text: string;
  details?: unknown;
}

export interface WorkspaceToolContext {
  toolCallId: string;
  signal?: AbortSignal;
  cwd?: string;
  onProgress?: (update: WorkspaceToolProgress) => void;
}

export interface WorkspaceToolImage {
  data: string;
  mimeType: string;
}

export interface WorkspaceToolResult {
  text: string;
  images?: WorkspaceToolImage[];
  details?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface WorkspaceTool {
  readonly name: string;
  readonly description: string;
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
  readonly parameters: unknown;
  readonly outputSchema?: unknown;
  prepareArguments?(input: unknown): unknown;
  execute(args: unknown, context: WorkspaceToolContext): Promise<WorkspaceToolResult>;
}
