import { EventEmitter } from "node:events";
import * as undici from "undici";

/** The longest we wait for one provider request (Pi's default is five minutes). */
export const HTTP_IDLE_TIMEOUT_MS = 900_000;

/** The process-wide HTTP client the providers' fetch goes through (A40).
 * Pi's CLI sets this up itself, but the SDK does not, and importing `undici` replaces Node's built-in
 * `NODE_USE_ENV_PROXY` dispatcher with a plain `Agent` (no proxy). Installing `EnvHttpProxyAgent` once at startup
 * and before any ModelRuntime/OAuth call ensures HTTP(S)_PROXY and long idle timeouts apply everywhere. */
let configured = false;
export function configureHttp(timeoutMs = HTTP_IDLE_TIMEOUT_MS): void {
  if (configured) return;
  configured = true;
  const dispatcher = new undici.EnvHttpProxyAgent({ allowH2: false, proxyTunnel: true, headersTimeout: timeoutMs, bodyTimeout: timeoutMs,
    connect: { autoSelectFamilyAttemptTimeout: 2_000 } });
  // Undici can emit an internal "error" while ending a body mid-stream; the stream still rejects, so only keep it
  // from crashing the process.
  EventEmitter.prototype.on.call(dispatcher, "error", () => {});
  undici.setGlobalDispatcher(dispatcher);
  undici.install?.();
}
