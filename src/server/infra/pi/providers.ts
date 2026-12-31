import { ModelRuntime, type CreateModelRuntimeOptions } from "@earendil-works/pi-coding-agent";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { builtinProviders, googleAiUltraProvider } from "@earendil-works/pi-ai/providers/all";
import { isBlockedModel, isBlockedProvider } from "../../shared/model-policy.js";
import { configureHttp } from "./http.js";

const GOOGLE_AI_ULTRA_ID = "google-ai-ultra";
let warnedPartialGoogleClient = false;

/** Optional Google `Desktop app` OAuth client override for Google AI Ultra plan.
 * When both env vars are set, Jarvy registers its own client instead of Pi's built-in one. */
function googleAiUltraClientOverride(): { clientId: string; clientSecret: string } | undefined {
  const clientId = process.env.JARVY_GOOGLE_AI_ULTRA_CLIENT_ID?.trim();
  const clientSecret = process.env.JARVY_GOOGLE_AI_ULTRA_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) return { clientId, clientSecret };
  if ((clientId || clientSecret) && !warnedPartialGoogleClient) {
    warnedPartialGoogleClient = true;
    console.warn("[models] Ignoring partial Google AI Ultra OAuth client env override; set both JARVY_GOOGLE_AI_ULTRA_CLIENT_ID and JARVY_GOOGLE_AI_ULTRA_CLIENT_SECRET.");
  }
  return undefined;
}

function googleAiUltraOverrideProvider(models?: readonly Model<Api>[]): Provider | undefined {
  const client = googleAiUltraClientOverride();
  if (!client) return undefined;
  const provider = googleAiUltraProvider(client);
  return models ? { ...provider, getModels: () => [...models], getAllModels: () => [...models] } : provider;
}

/** Providers of Jarvy's own, beside the ones Pi has built in (A91): Pi objects like those, by ID. */
const OWN: Record<string, (models?: readonly Model<Api>[]) => Provider> = {};
/** Where an own provider's models take their price from, given the catalog's entries by provider and model ID. */
type Price = (id: string, listed: (provider: string, id: string) => Model<Api>["cost"] | undefined) => Model<Api>["cost"] | undefined;
const PRICES: Record<string, Price> = {};

/** Pi's built-in providers including `google-ai-ultra`, filtered by the model blocklist (A120). */
export const piBuiltinProviders = (): Provider[] => [
  ...builtinProviders(),
  googleAiUltraProvider(googleAiUltraClientOverride() ?? { clientId: "", clientSecret: "" }),
].filter(provider => !isBlockedProvider(provider.id))
  .map(provider => {
    const models = provider.getModels().filter(model => !isBlockedModel(model.id, model.name));
    return { ...provider, getModels: () => models };
  });
/** One of Jarvy's own providers, listing `models` instead of its own when given; undefined for Pi's. */
export const ownProvider = (id: string, models?: readonly Model<Api>[]): Provider | undefined => OWN[id]?.(models);
/** A native runtime provider override (e.g. env-configured OAuth client) that must be kept when registering models. */
export const runtimeProviderOverride = (id: string, models?: readonly Model<Api>[]): Provider | undefined =>
  id === GOOGLE_AI_ULTRA_ID ? googleAiUltraOverrideProvider(models) : undefined;
export const ownProviders = (): Provider[] => Object.values(OWN).map(make => make());
export const allProviders = (): Provider[] => [...piBuiltinProviders(), ...ownProviders()];
/** An own provider's model with its price, read from the catalog's `listed` entries; unchanged without one. */
export function priceOwn<T extends Model<Api>>(providerId: string, model: T, listed: Parameters<Price>[1]): T {
  const cost = PRICES[providerId]?.(model.id, listed);
  return cost ? { ...model, cost } : model;
}

/** Pi's model runtime with Jarvy's own providers and env overrides registered on it: every runtime Jarvy makes comes from here. */
export async function createRuntime(options: CreateModelRuntimeOptions): Promise<ModelRuntime> {
  configureHttp();
  const runtime = await ModelRuntime.create(options);
  const googleAiUltra = googleAiUltraOverrideProvider();
  if (googleAiUltra) runtime.registerNativeProvider(googleAiUltra);
  for (const provider of ownProviders()) runtime.registerNativeProvider(provider);
  return runtime;
}
