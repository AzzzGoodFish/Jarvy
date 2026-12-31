/** Model and provider blocklist policy (A120): Anthropic built-in connections and Claude models are blocked,
 * while the `anthropic-messages` wire protocol remains available for non-Claude providers and custom gateways. */
const BLOCKED_PROVIDER_RE = /^anthropic(?:[._-]|$)|claude/i;
const BLOCKED_MODEL_RE = /claude|(?:^|[^a-z0-9])anthropic[./:_-]/i;

/** Whether a provider ID (built-in or custom) is blocked. */
export function isBlockedProvider(providerName: string): boolean {
  const value = providerName.trim();
  return value.length > 0 && BLOCKED_PROVIDER_RE.test(value);
}

/** Whether a base URL targets an Anthropic-hosted endpoint (e.g. `api.anthropic.com`). */
export function isBlockedBaseUrl(baseUrl: string): boolean {
  const value = baseUrl.trim();
  if (!value) return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === "anthropic.com" || host.endsWith(".anthropic.com");
  } catch {
    return false;
  }
}

/** Whether a model ID or display name refers to a blocked Claude / Anthropic model. */
export function isBlockedModel(modelId: string, modelName?: string): boolean {
  if (BLOCKED_MODEL_RE.test(modelId.trim())) return true;
  if (modelName && BLOCKED_MODEL_RE.test(modelName.trim())) return true;
  return false;
}

/** Whether a connection is blocked by its provider ID or endpoint URL. */
export function isBlockedConnection(connection: { providerName: string; baseUrl?: string }): boolean {
  return isBlockedProvider(connection.providerName) || isBlockedBaseUrl(connection.baseUrl ?? "");
}
