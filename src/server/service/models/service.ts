import type { Store } from "../../infra/storage/store.js";
import type { BotModelGroup, CliBackendStatus, ConfiguredModel, ModelConnection, ModelResetPlan } from "../../../contract/models.js";
import { cliProviderOptions } from "../../shared/cli-providers.js";
import { isBlockedBaseUrl, isBlockedConnection, isBlockedModel, isBlockedProvider } from "../../shared/model-policy.js";
import { RuntimeFault } from "../../shared/runtime.js";
import type { CredentialCoordinator } from "../../infra/credentials/coordinator.js";
import { cliDriverById } from "../../infra/cli/registry.js";
import type { CredentialLogins } from "../../infra/pi/auth.js";
import { providerCatalog, type ModelCatalog } from "../../infra/pi/catalog.js";
import { modelCatalog, providerModels } from "../../infra/pi/model.js";
import { ConnectionCredentials } from "../../infra/pi/credentials.js";
import { thinkingOptions } from "../../infra/pi/thinking.js";
import { autoconfigure } from "../../infra/pi/autoconfig.js";
import { discoverModels } from "../../infra/models/discovery.js";
import { ConnectionQuotas } from "./quota.js";

const CLI_PROBE_TTL_MS = 60_000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/** Model settings and credential operations; HTTP never constructs SDK credentials. */
export class ModelService {
  /** Subscription connections' usage limits (A94). */
  private readonly quotas: ConnectionQuotas;
  private readonly cliStatusCache = new Map<string, CacheEntry<CliBackendStatus>>();
  private readonly cliModelsCache = new Map<string, CacheEntry<ConfiguredModel[]>>();
  private readonly cliStatusInflight = new Map<string, Promise<CliBackendStatus>>();
  private readonly cliModelsInflight = new Map<string, Promise<ConfiguredModel[]>>();
  constructor(private readonly store: Store, private readonly credentials: CredentialCoordinator,
    private readonly logins: CredentialLogins, private readonly changed: (connectionId: string) => void,
    private readonly cleared: (botIds: readonly string[]) => Promise<void>, private readonly models: ModelCatalog) {
    this.quotas = new ConnectionQuotas(store, credentials);
  }
  private required(value: ModelConnection | null): ModelConnection {
    if (!value) throw new RuntimeFault("connection_missing", "Connection not found", 404);
    return value;
  }
  list() { return this.store.connections.list(); }
  create(input: Record<string, unknown>) { return this.store.connections.create(input); }
  update(id: string, input: Record<string, unknown>) {
    const saved = this.required(this.store.connections.update(id, input));
    this.changed(id); return saved;
  }
  async delete(id: string) {
    await this.logins.cancel(id);
    const clearedBotIds = this.store.connections.delete(id);
    if (!clearedBotIds) throw new RuntimeFault("connection_missing", "Connection not found", 404);
    this.quotas.forget(id);
    await this.cleared(clearedBotIds);
  }
  saveCredential(id: string, input: Record<string, unknown>) {
    const saved = this.required(this.store.connections.saveCredential(id, input));
    this.changed(id); return saved;
  }
  saveModel(id: string, model: unknown, originalId?: string) {
    const saved = this.required(this.store.connections.saveModel(id, model, originalId));
    this.changed(id); return saved;
  }
  async deleteModel(id: string, modelId: string) {
    const result = this.store.connections.deleteModel(id, modelId);
    if (!result) throw new RuntimeFault("connection_missing", "Connection not found", 404);
    await this.cleared(result.clearedBotIds);
    return result.connection;
  }
  providers() {
    return [...providerCatalog(this.models.providers()), ...cliProviderOptions()].sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Brings pi.dev's newer catalog entries in the background (A49), checking every 4 hours while running (A62). */
  startCatalog() { this.models.start(); }
  stopCatalog() { this.models.stop(); }
  private async cachedCliModels(provider: string, signal?: AbortSignal, refresh = false): Promise<ConfiguredModel[]> {
    const driver = cliDriverById(provider);
    if (!driver) throw new RuntimeFault("runtime_failed", `Unsupported CLI provider: ${provider}`, 400);
    const now = Date.now();
    const cached = !refresh ? this.cliModelsCache.get(provider) : undefined;
    if (cached && cached.expiresAt > now) return cached.value;
    const inflight = !refresh ? this.cliModelsInflight.get(provider) : undefined;
    if (inflight) return inflight;
    const task = driver.listModels(signal).then(models => {
      const allowed = models.filter(model => !isBlockedModel(model.id, model.name));
      this.cliModelsCache.set(provider, { value: allowed, expiresAt: Date.now() + CLI_PROBE_TTL_MS });
      return allowed;
    }).finally(() => {
      if (this.cliModelsInflight.get(provider) === task) this.cliModelsInflight.delete(provider);
    });
    this.cliModelsInflight.set(provider, task);
    return task;
  }
  async builtinModels(provider: string, signal?: AbortSignal, refresh = false) {
    if (isBlockedProvider(provider)) return [];
    if (cliDriverById(provider)) return this.cachedCliModels(provider, signal, refresh);
    if (refresh) await this.models.check();
    return providerModels(this.models.providers(), provider);
  }
  async catalog(id: string, signal?: AbortSignal, refresh = false) {
    const connection = this.required(this.store.connections.get(id));
    if (isBlockedConnection(connection)) return [];
    if (connection.authType === "cli") return this.cachedCliModels(connection.providerName, signal, refresh);
    if (refresh) await this.models.check();
    const credentials = new ConnectionCredentials(this.store.credentials, this.credentials, this.store.account.userMemberId(), id, connection.providerName);
    return modelCatalog(credentials, connection.providerName, this.models);
  }
  async cliProviderStatus(provider: string, signal?: AbortSignal, refresh = false): Promise<CliBackendStatus> {
    const driver = cliDriverById(provider);
    if (!driver) throw new RuntimeFault("connection_missing", `Unsupported CLI provider: ${provider}`, 404);
    const now = Date.now();
    const cached = !refresh ? this.cliStatusCache.get(provider) : undefined;
    if (cached && cached.expiresAt > now) return cached.value;
    const inflight = !refresh ? this.cliStatusInflight.get(provider) : undefined;
    if (inflight) return inflight;
    const task = driver.probe(signal).then(status => {
      if (status.available && status.authenticated) {
        this.cliStatusCache.set(provider, { value: status, expiresAt: Date.now() + CLI_PROBE_TTL_MS });
      } else {
        this.cliStatusCache.delete(provider);
      }
      return status;
    }).finally(() => {
      if (this.cliStatusInflight.get(provider) === task) this.cliStatusInflight.delete(provider);
    });
    this.cliStatusInflight.set(provider, task);
    return task;
  }
  async cliConnectionStatus(id: string, signal?: AbortSignal, refresh = false): Promise<CliBackendStatus> {
    const connection = this.required(this.store.connections.get(id));
    if (connection.authType !== "cli") throw new RuntimeFault("runtime_failed", "Connection is not a CLI provider.", 400);
    return this.cliProviderStatus(connection.providerName, signal, refresh);
  }
  /** What resetting a built-in connection's models would do (A62), after checking pi.dev now. */
  async resetPlan(id: string): Promise<ModelResetPlan> { return (await this.resetting(id)).plan; }
  /** Resets a built-in connection to the catalog (A62): its address and protocol back to the provider's, each saved model
   * that the catalog has set to its entry, the others removed and their Bots left to pick another model. The login or key
   * and the connection's name stay. */
  async reset(id: string): Promise<ModelConnection> {
    const { connection, plan, api, defaults } = await this.resetting(id);
    const result = this.store.connections.reset(id, api, plan.reset.map(modelId => defaults.get(modelId)!), plan.removed.map(model => model.id));
    if (!result) throw new RuntimeFault("connection_missing", "Connection not found", 404);
    await this.cleared(result.clearedBotIds);
    this.changed(connection.id);
    return result.connection;
  }
  private async resetting(id: string) {
    const connection = this.required(this.store.connections.get(id));
    if (isBlockedConnection(connection)) throw new RuntimeFault("provider_blocked", "Anthropic / Claude providers are not supported in Jarvy.", 403);
    if (connection.kind !== "builtin") throw new RuntimeFault("reset_custom", "A custom connection has no catalog to reset to.", 400);
    if (connection.authType !== "cli") await this.models.check();
    const defaults = new Map((await this.catalog(id)).map(model => [model.id, model] as [string, ConfiguredModel]));
    const provider = this.providers().find(entry => entry.id === connection.providerName);
    const api = connection.providerName === "openai-codex" ? "openai-codex-responses" : provider?.api ?? connection.api;
    const plan: ModelResetPlan = {
      reset: connection.models.filter(model => defaults.has(model.id)).map(model => model.id),
      removed: connection.models.filter(model => !defaults.has(model.id)).map(model => ({ id: model.id, name: model.name, bots: this.store.connections.botsUsing(id, model.id) })),
    };
    return { connection, plan, api, defaults };
  }
  discover(input: Record<string, unknown>, signal: AbortSignal) {
    if (typeof input.baseUrl !== "string") throw new RuntimeFault("discovery_url_missing", "Enter the API URL.", 400);
    let key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (!key && typeof input.connectionId === "string") {
      this.required(this.store.connections.get(input.connectionId));
      const credential = this.store.credentials.read(this.store.account.userMemberId(), input.connectionId)?.value;
      if (credential?.type === "api_key") key = credential.key ?? "";
    }
    if (!key) throw new RuntimeFault("discovery_key", "Enter the API key.", 400);
    return discoverModels({ api: String(input.api ?? "openai-completions"), baseUrl: input.baseUrl, key }, signal);
  }
  /** Suggests model fields from Pi's catalog (with pi.dev's newer entries, A49); the caller decides whether to save them. */
  autoconfigure(input: Record<string, unknown>) {
    const text = (value: unknown) => typeof value === "string" && value.trim() && value.length <= 200 ? value.trim() : null;
    const modelId = text(input.modelId), api = text(input.api);
    if (!modelId || !api) throw new RuntimeFault("autoconfig_model", "Enter the model ID.", 400);
    if (isBlockedModel(modelId)) throw new RuntimeFault("model_blocked", "Claude models are blocked in Jarvy.", 403);
    let choice: { provider: string; modelId: string } | undefined;
    if (input.choice !== undefined) {
      const raw = input.choice as Record<string, unknown> | null;
      const provider = text(raw?.provider), chosen = text(raw?.modelId);
      if (!provider || !chosen) throw new RuntimeFault("autoconfig_source", "The setup source isn't valid.", 400);
      if (isBlockedProvider(provider) || isBlockedModel(chosen)) throw new RuntimeFault("model_blocked", "Claude models are blocked in Jarvy.", 403);
      choice = { provider, modelId: chosen };
    }
    return autoconfigure(this.models.piProviders(), modelId, api, choice);
  }
  options(): BotModelGroup[] {
    return this.list()
      .filter(connection => !isBlockedConnection(connection))
      .map(connection => ({
        id: connection.id, name: connection.displayName,
        models: connection.models
          .filter(model => !isBlockedModel(model.id, model.name) && !isBlockedBaseUrl(model.baseUrl ?? ""))
          .map(model => ({ id: model.id, name: model.name, thinking: thinkingOptions(model), thinkingLevelMap: model.thinkingLevelMap })),
      }))
      .filter(group => group.models.length > 0);
  }
  loginStatus(id: string) { return this.logins.status(id); }
  startLogin(id: string) { this.quotas.forget(id); return this.logins.start(id); }
  cancelLogin(id: string) { return this.logins.cancel(id); }
  loginInput(id: string, input: Record<string, unknown>) { return this.logins.input(id, input); }
  async logout(id: string) { await this.logins.logout(id); this.quotas.forget(id); }
  /** A connection's usage limits (A94); `refresh` checks now. */
  quota(id: string, refresh = false) { return this.quotas.get(id, refresh); }
  /** A Bot's model reply came with these headers (A94). */
  observeReply(connectionId: string, provider: string, headers: Record<string, string>) { this.quotas.observe(connectionId, provider, headers); }
}
