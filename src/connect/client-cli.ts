import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DEVICE_ENROLL_PATH } from "../contract/device.js";
import { call, Connector, fetchRoot, findShells, type Status, type Trust } from "./connector.js";
import { SandboxHost } from "./sandbox-host.js";
import { ClientAutoUpdater, clientCurrentVersion } from "./updater.js";

/** Compute-node runtime core for standalone `jarvy-node` (A96, A108, A110, A115):
 * pairs via single-use pairing token (`join`) or interactive sign-in (`login`), always hosts
 * Docker/KVM sandboxes for the compute pool, and allows grant-gated host access. */

export interface SavedClientConfig {
  server: string;
  token: string;
  ca: string | null;
  name: string;
  sandboxImage?: string;
  maxContainers?: number;
  idlePauseMin?: number;
  idleReclaimMin?: number;
}

export function defaultNodeConfigDir(): string {
  if (process.env.JARVY_NODE_DIR) return resolve(process.env.JARVY_NODE_DIR);
  return process.platform === "win32"
    ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Jarvy", "node")
    : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "jarvy-node");
}

export const clientConfigFile = (dir: string) => join(resolve(dir), "device.json");

export async function loadClientConfig(dir: string): Promise<SavedClientConfig | null> {
  return readFile(clientConfigFile(dir), "utf8")
    .then(text => JSON.parse(text) as SavedClientConfig)
    .catch(() => null);
}

export async function saveClientConfig(dir: string, saved: SavedClientConfig): Promise<void> {
  await mkdir(resolve(dir), { recursive: true, mode: 0o700 });
  await writeFile(clientConfigFile(dir), JSON.stringify(saved, null, 2), { mode: 0o600 });
}

export async function removeClientConfig(dir: string): Promise<boolean> {
  const existing = await loadClientConfig(dir);
  if (!existing) return false;
  await rm(clientConfigFile(dir), { force: true });
  return true;
}

const normalizeFp = (value: string) => value.trim().toUpperCase();

/** Zero-password pairing using a platform-issued single-use token (`jarvy-node join`, A111, A115). */
export async function enrollClient(
  dir: string,
  options: {
    server: string;
    token: string;
    fingerprint?: string;
    name?: string;
    sandboxImage?: string;
    maxContainers?: number;
    idlePauseMin?: number;
    idleReclaimMin?: number;
  },
): Promise<SavedClientConfig> {
  const server = new URL(options.server).origin;
  const deviceName = options.name?.trim() || hostname();
  let trust: Trust = { ca: null };
  if (new URL(server).protocol === "https:") {
    const root = await fetchRoot(server, null, options.token);
    if (root) {
      const expected = options.fingerprint ? normalizeFp(options.fingerprint) : "";
      if (!expected) {
        throw new Error(`Server uses a self-signed root certificate (SHA-256 ${root.fingerprint}). Pass --fingerprint <sha256> to verify it.`);
      }
      if (normalizeFp(root.fingerprint) !== expected) {
        throw new Error(`Root certificate fingerprint mismatch (expected ${expected}, got ${root.fingerprint})`);
      }
      trust = { ca: root.pem };
    }
  }
  const res = await call(server, trust, "POST", DEVICE_ENROLL_PATH, {
    headers: { "X-Pairing-Token": options.token },
    body: JSON.stringify({ token: options.token, name: deviceName }),
  });
  if (res.status !== 201) {
    let reason = res.body.toString("utf8").slice(0, 200);
    try { reason = (JSON.parse(reason) as { error?: string; message?: string }).error ?? reason; } catch { /* ignore */ }
    throw new Error(`Enrollment failed (${res.status}): ${reason}`);
  }
  const { device, token } = JSON.parse(res.body.toString("utf8")) as { device: { name: string }; token: string };
  const saved: SavedClientConfig = {
    server,
    token,
    ca: trust.ca,
    name: device.name,
    ...(options.sandboxImage ? { sandboxImage: options.sandboxImage } : {}),
    ...(options.maxContainers ? { maxContainers: options.maxContainers } : {}),
    ...(options.idlePauseMin ? { idlePauseMin: options.idlePauseMin } : {}),
    ...(options.idleReclaimMin ? { idleReclaimMin: options.idleReclaimMin } : {}),
  };
  await saveClientConfig(dir, saved);
  console.log(`Enrolled as "${device.name}" (${server}).`);
  return saved;
}

/** Interactive pairing fallback: verifies Jarvy's self-signed root certificate (if any), signs in as the owner,
 * registers this computer via `POST /api/environments/devices`, and persists `device.json` (0600). */
export async function pairClient(dir: string, serverInput: string, name?: string): Promise<SavedClientConfig> {
  if (!process.stdin.isTTY) throw new Error("Interactive login requires a TTY; use `jarvy-node join <server-url> --token <token>` instead.");
  const server = new URL(serverInput).origin;
  const deviceName = name?.trim() || hostname();
  const ask = prompter();
  let trust: Trust = { ca: null };
  try {
    if (new URL(server).protocol === "https:") {
      const root = await fetchRoot(server);
      if (root) {
        console.log(`Jarvy's root certificate: SHA-256 ${root.fingerprint}`);
        console.log("Check that it matches the fingerprint in Jarvy's Settings › Network.");
        if (!/^y(es)?$/i.test((await ask.line("Does it match? (y/N) ")).trim())) {
          throw new Error("Not connected: the certificate wasn't confirmed");
        }
        trust = { ca: root.pem };
      }
    }
    const username = (await ask.line("Jarvy username: ")).trim();
    const password = await ask.hidden("Password: ");
    let login = await call(server, trust, "POST", "/api/login", { body: JSON.stringify({ username, password }) });
    if (login.status === 401) {
      let code: string | undefined;
      try { code = (JSON.parse(login.body.toString()) as { code?: string }).code; } catch { /* ignore */ }
      if (code === "totp_required") {
        const totp = (await ask.line("2FA code (or recovery code): ")).trim();
        login = await call(server, trust, "POST", "/api/login", { body: JSON.stringify({ username, password, totp }) });
      }
    }
    ask.close();
    if (login.status !== 200) throw new Error(login.status === 401 ? "Wrong username, password, or 2FA code" : `Sign-in failed (${login.status})`);
    const cookie = ([] as string[]).concat(login.headers["set-cookie"] ?? []).map(line => line.split(";")[0]).join("; ");
    let created: Awaited<ReturnType<typeof call>>;
    try {
      created = await call(server, trust, "POST", "/api/environments/devices", { headers: { Cookie: cookie }, body: JSON.stringify({ name: deviceName }) });
    } finally {
      if (cookie) await call(server, trust, "POST", "/api/logout", { headers: { Cookie: cookie } }).catch(() => {});
    }
    if (created.status !== 201) throw new Error(`Couldn't register this node (${created.status}): ${created.body.toString().slice(0, 200)}`);
    const { device, token } = JSON.parse(created.body.toString()) as { device: { name: string }; token: string };
    const saved: SavedClientConfig = { server, token, ca: trust.ca, name: device.name };
    await saveClientConfig(dir, saved);
    console.log(`Registered as "${device.name}" (${server}).`);
    return saved;
  } catch (error) {
    ask.close();
    throw error;
  }
}

export async function ensureClientPaired(
  dir: string,
  options: { server?: string; name?: string; reset?: boolean },
): Promise<SavedClientConfig> {
  const existing = options.reset ? null : await loadClientConfig(dir);
  const targetServer = options.server ? new URL(options.server).origin : existing?.server;
  if (!targetServer) {
    throw new Error("No Jarvy server configured. Run: jarvy-node join <server-url> --token <token>");
  }
  if (!existing || existing.server !== targetServer) {
    return pairClient(dir, targetServer, options.name);
  }
  return existing;
}

export interface SandboxCliOptions {
  image?: string;
  maxContainers?: number;
  idlePauseMs?: number;
  idleReclaimMs?: number;
}

export interface RunClientOptions {
  dir: string;
  saved: SavedClientConfig;
  sandbox?: SandboxCliOptions;
  /** Enables automatic idle self-update & graceful restart (default true, A113). */
  autoUpdate?: boolean;
  onReady?: (meta: { url: string; name: string }) => void;
  onStop?: () => void;
}

/** Runs the outbound WebSocket compute node in the foreground until SIGINT/SIGTERM. */
export async function runClientForeground(options: RunClientOptions): Promise<void> {
  const { dir, saved } = options;
  const shells = findShells();
  console.log(`Shells here: ${[shells.bash && `bash (${shells.bash})`, shells.powershell && `PowerShell (${shells.powershell})`].filter(Boolean).join(", ") || "none found"}`);

  let readySignalled = false;
  const signalOnce = () => {
    if (readySignalled) return;
    readySignalled = true;
    clearTimeout(readyTimer);
    options.onReady?.({ url: saved.server, name: saved.name });
  };
  const readyTimer = setTimeout(signalOnce, 2000);
  readyTimer.unref();

  let connector!: Connector;
  const image = options.sandbox?.image ?? saved.sandboxImage;
  const maxContainers = options.sandbox?.maxContainers ?? saved.maxContainers;
  const idlePauseMs = options.sandbox?.idlePauseMs ?? (saved.idlePauseMin ? saved.idlePauseMin * 60_000 : undefined);
  const idleReclaimMs = options.sandbox?.idleReclaimMs ?? (saved.idleReclaimMin ? saved.idleReclaimMin * 60_000 : undefined);

  const sandboxHost = new SandboxHost({
    baseDir: resolve(dir),
    image,
    maxContainers,
    idlePauseMs,
    idleReclaimMs,
    onStateChanged: () => connector?.notifySandboxState(),
  });
  console.log(`Compute node ready (max=${maxContainers ?? 8}${image ? `, image=${image}` : ""})`);

  let input: ReturnType<typeof createInterface> | null = null;
  const autoUpdateEnabled = options.autoUpdate !== false
    && process.env.JARVY_NODE_NO_AUTO_UPDATE !== "1"
    && process.env.JARVY_CLIENT_NO_AUTO_UPDATE !== "1";
  const updater = autoUpdateEnabled
    ? new ClientAutoUpdater({
      server: saved.server,
      trust: { ca: saved.ca },
      token: saved.token,
      isIdle: () => connector.isIdle(),
      onBeforeRestart: () => {
        clearTimeout(readyTimer);
        connector.stop();
        input?.close();
        options.onStop?.();
      },
    })
    : null;

  const ver = clientCurrentVersion();
  connector = new Connector({
    server: saved.server,
    token: saved.token,
    trust: { ca: saved.ca },
    cache: join(resolve(dir), "daemon"),
    client: ver !== "0.0.0" ? `jarvy-node-${ver}` : "jarvy-node-1",
    sandboxHost,
    onStatus: status => {
      console.log(`[${new Date().toLocaleTimeString()}] ${describeStatus(status)}`);
      if (status.state === "online" || status.state === "unpaired" || status.state === "outdated") signalOnce();
    },
    onServerVersion: serverVer => updater?.notifyServerVersion(serverVer),
    log: text => { if (process.env.JARVY_CONNECTOR_DEBUG) console.error(text); },
  });
  updater?.start();
  connector.start();

  if (process.stdin.isTTY) {
    console.log("Type p and Enter to pause or resume Bots' work here; Ctrl+C to stop.");
    let paused = false;
    input = createInterface({ input: process.stdin });
    input.on("line", line => {
      if (line.trim() === "p") {
        paused = !paused;
        connector.setPaused(paused);
        console.log(paused ? "Paused: Bots can't work here until you resume." : "Resumed.");
      }
    });
  }

  await new Promise<void>(resolveStop => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(readyTimer);
      updater?.stop();
      connector.stop();
      input?.close();
      options.onStop?.();
      setTimeout(() => { resolveStop(); process.exit(0); }, 250);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

function describeStatus(status: Status): string {
  switch (status.state) {
    case "connecting": return "Connecting…";
    case "online": return `Connected as "${status.name}"${status.working.length ? `; working here: ${status.working.join(", ")}` : ""}`;
    case "offline": return `${status.reason}${status.retryIn ? `; trying again in ${Math.round(status.retryIn / 1000)} s` : ""}`;
    case "unpaired": return "This node was unpaired in Jarvy. Run `jarvy-node join <server-url> --token <token>` to pair it again.";
    case "outdated": return `This jarvy-node is too old for this Jarvy (protocol ${status.protocol}); run \`jarvy-node update\`.`;
  }
}

function prompter() {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let muted = false;
  let closed = false;
  const write = rl as unknown as { _writeToOutput: (text: string) => void };
  const original = write._writeToOutput.bind(rl);
  write._writeToOutput = text => { if (!muted || text.includes("\n")) original(muted ? "\n" : text); };
  return {
    line: (question: string) => new Promise<string>(resolveLine => rl.question(question, resolveLine)),
    hidden: (question: string) => new Promise<string>(resolveLine => {
      rl.question(question, answer => { muted = false; resolveLine(answer); });
      muted = true;
    }),
    close: () => { if (!closed) { closed = true; rl.close(); } },
  };
}
