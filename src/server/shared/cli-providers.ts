import type { ProviderOption } from "../../contract/models.js";

export interface CliProviderSpec {
  readonly id: string;
  readonly name: string;
  readonly api: string;
  readonly backendKind: string;
  readonly binary: string;
}

/** Built-in CLI-backed model providers managed by Jarvy. */
export const CLI_PROVIDERS: readonly CliProviderSpec[] = [
  {
    id: "antigravity-cli",
    name: "Antigravity CLI",
    api: "cli-antigravity",
    backendKind: "cli:agy",
    binary: "agy",
  },
];

export const CLI_APIS = new Set(CLI_PROVIDERS.map(provider => provider.api));

export function cliProviderById(id: string): CliProviderSpec | undefined {
  return CLI_PROVIDERS.find(provider => provider.id === id);
}

export function cliProviderByApi(api: string): CliProviderSpec | undefined {
  return CLI_PROVIDERS.find(provider => provider.api === api);
}

export function cliProviderOptions(): ProviderOption[] {
  return CLI_PROVIDERS.map(provider => ({
    id: provider.id,
    name: provider.name,
    authType: "cli" as const,
    api: provider.api,
    modelCount: 0,
  }));
}

export function backendKindForConnection(
  connection: { authType: string; providerName: string; api: string } | null | undefined,
): string {
  if (!connection || connection.authType !== "cli") return "pi";
  return cliProviderById(connection.providerName)?.backendKind
    ?? cliProviderByApi(connection.api)?.backendKind
    ?? `cli:${connection.providerName}`;
}
