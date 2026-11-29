#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJarvyServer } from "./api/server.js";
import { PublishedListeners } from "./api/published.js";
import { defaultDataDir } from "./infra/storage/store.js";
import { isLoopbackHost, lanAddresses } from "./infra/tls/certificates.js";
import { Application } from "./application.js";
import {
  daemonLogPath, removePidFile, runningDaemon, signalDaemonReady, startDaemon, stopDaemon, writePidFile,
} from "../common/daemon.js";
import { initializeAccount, runGateKey, runResetPassword, runUnlockLogin } from "./cli-account.js";
import { loadOrCreateApiGateKey } from "./service/account/gate.js";
import { loadServerCloud, runServerBackup, runServerRestore } from "./cli-cloud.js";
import { respawnServerAfterShutdown, runServerUpdate } from "./cli-update.js";
import { createServerShutdown } from "./shutdown.js";
import { cloudConfigPath } from "./infra/cloud/config.js";

const SERVER_PID = "jarvy.pid";
const SERVER_LOG = "jarvy.log";

function option(args: string[], flag: string, fallback: string): string {
  const prefix = `${flag}=`;
  const inline = args.find(arg => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(flag);
  if (index === -1) return fallback;
  if (!args[index + 1] || args[index + 1]!.startsWith("--")) throw new Error(`${flag} needs a value`);
  return args[index + 1]!;
}

function optionalOption(args: string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  const inline = args.find(arg => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  if (!args[index + 1] || args[index + 1]!.startsWith("--")) throw new Error(`${flag} needs a value`);
  return args[index + 1]!;
}

/** Beyond this machine Jarvy serves HTTPS with its own certificate (A51); plain HTTP from other machines only when the
 * owner allows it in Settings. */
function reachNotes(host: string, port: number, allowHttp: boolean): { info: string[]; warning: string | null } {
  if (isLoopbackHost(host)) return { info: [], warning: null };
  const info = lanAddresses(host).map(address => `On your network: https://${address.includes(":") ? `[${address}]` : address}:${port}`);
  info.push("To trust Jarvy on other devices, install its certificate from Settings → Network.");
  return { info, warning: allowHttp ? "WARNING: HTTP access is allowed in Settings → Network, so passwords and conversations reach other devices unencrypted." : null };
}

function securityOptions(args: string[], dataDir: string) {
  const tlsOnly = args.includes("--tls-only") || process.env.JARVY_TLS_ONLY === "1";
  const noWeb = args.includes("--no-web") || process.env.JARVY_NO_WEB === "1";
  const trustProxy = args.includes("--trust-proxy") || process.env.JARVY_TRUST_PROXY === "1";
  const explicitGateKey = optionalOption(args, "--api-gate-key")?.trim() || process.env.JARVY_API_GATE_KEY?.trim() || "";
  const apiGateEnabled = Boolean(explicitGateKey) || args.includes("--api-gate") || process.env.JARVY_API_GATE === "1";
  let apiGateKey: string | null = null;
  let apiGatePath: string | null = null;
  if (apiGateEnabled) {
    if (explicitGateKey) {
      if (explicitGateKey.length < 16) throw new Error("--api-gate-key / JARVY_API_GATE_KEY must be at least 16 characters");
      apiGateKey = explicitGateKey;
    } else {
      const loaded = loadOrCreateApiGateKey(dataDir);
      apiGateKey = loaded.key;
      apiGatePath = loaded.path;
    }
  }
  const rawLocalWebPort = optionalOption(args, "--local-web-port") ?? process.env.JARVY_LOCAL_WEB_PORT;
  let localWebPort: number | null = null;
  if (rawLocalWebPort !== undefined && rawLocalWebPort !== "") {
    localWebPort = Number(rawLocalWebPort);
    if (!Number.isInteger(localWebPort) || localWebPort < 1 || localWebPort > 65535) {
      throw new Error("--local-web-port must be between 1 and 65535");
    }
  }
  return { tlsOnly, noWeb, apiGate: apiGateEnabled, apiGateKey, apiGatePath, trustProxy, localWebPort };
}

function listenOptions(args: string[]) {
  const host = option(args, "--host", "127.0.0.1");
  const port = Number(option(args, "--port", "8080"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port must be between 1 and 65535");
  const wildcard = host === "0.0.0.0" || host === "::";
  return { host, port, url: wildcard || isLoopbackHost(host) ? `http://${wildcard ? "localhost" : host}:${port}` : `https://${host}:${port}` };
}

function printRootHelp(): void {
  console.log([
    "Usage: jarvy server <command> [options]",
    "",
    "Server commands (control plane):",
    "  jarvy server init    [--data-dir <path>] [--storage <s3://...>]  Set up the owner account",
    "  jarvy server start   [--host <host>] [--port <port>] [--data-dir <path>] [--storage <s3://...>]",
    "                                                                   Start the server in the background",
    "  jarvy server stop    [--data-dir <path>]                         Stop the background server",
    "  jarvy server run     [--host <host>] [--port <port>] [--data-dir <path>] [--storage <s3://...>]",
    "                                                                   Run the server in the foreground",
    "  jarvy server status  [--data-dir <path>]                         Show server & cloud sync status",
    "  jarvy server backup  [--data-dir <path>] [--storage <s3://...>]  Run an on-demand encrypted backup to S3",
    "  jarvy server restore --storage <s3://...> --recovery-key <key>   Restore data & master key from S3",
    "  jarvy server reset-2fa [--data-dir <path>]                       Disable 2FA locally (recovery escape hatch)",
    "  jarvy server reset-password [--username <name>] [--data-dir <path>]",
    "                                                                   Reset owner password (and optionally username) locally",
    "  jarvy server unlock-login [--data-dir <path>]                    Clear active login brute-force lockouts",
    "  jarvy server gate-key [--rotate] [--data-dir <path>]             Show or rotate the stealth --api-gate key",
    "  jarvy server update  [--data-dir <path>] [--check]               Check for or install the latest Jarvy release",
    "",
    "Compute nodes use the standalone `jarvy-node` CLI (@goodfish/jarvy-node); remote hosts use `jarvy-agent`.",
    "Run `jarvy server --help` for server details.",
  ].join("\n"));
}

async function handleServer(args: string[]): Promise<void> {
  const action = args[0];
  const rest = args.slice(1);
  if (!action || action === "help" || action === "--help" || action === "-h" || rest.includes("--help") || rest.includes("-h")) {
    console.log([
      "Usage: jarvy server <init|start|stop|run|status|backup|restore|reset-2fa|reset-password|unlock-login> [options]",
      "  init           set up the owner account interactively",
      "  start          start the server in the background (logs to <data-dir>/jarvy.log)",
      "  stop           stop the background server cleanly (flushing final cloud sync)",
      "  run            run the server in the foreground (Ctrl+C stops)",
      "  status         show whether the server is running",
      "  backup         run a standalone encrypted backup snapshot to S3",
      "  restore        restore a Jarvy data directory and master key from S3",
      "  reset-2fa      disable TOTP 2FA locally (emergency recovery)",
      "  reset-password reset owner password (and optionally --username <name>) locally",
      "  unlock-login   clear active brute-force login lockouts locally",
      "  gate-key       show or rotate the stealth --api-gate key",
      "Options:",
      "  --data-dir <path>           data directory (default: ~/.jarvy or $JARVY_DATA_DIR)",
      "  --host <host>               bind address (default: 127.0.0.1)",
      "  --port <port>               listen port (default: 8080)",
      "  --no-web                    disable public web UI on main port (API & WS only, or $JARVY_NO_WEB=1)",
      "  --api-gate                  hide public HTTP/WS behind bare 404 unless X-Jarvy-Gate matches ($JARVY_API_GATE=1)",
      "  --api-gate-key <key>        explicit stealth API gate key (16+ chars, or $JARVY_API_GATE_KEY)",
      "  --local-web-port <port>     serve web UI strictly on 127.0.0.1:<port> for SSH tunnel/VPN ($JARVY_LOCAL_WEB_PORT)",
      "  --tls-only                  drop non-TLS connections immediately on main port ($JARVY_TLS_ONLY=1)",
      "  --trust-proxy               trust X-Forwarded-For from loopback/LAN reverse proxies ($JARVY_TRUST_PROXY=1)",
      "  --storage <s3://...>        S3 bucket/prefix (or $JARVY_STORAGE_URL)",
      "  --storage-endpoint <url>    S3 endpoint URL (or $JARVY_STORAGE_ENDPOINT)",
      "  --storage-region <region>   S3 region (default: auto, or $JARVY_STORAGE_REGION)",
      "  --storage-access-key <key>  S3 access key (or $JARVY_STORAGE_ACCESS_KEY)",
      "  --storage-secret-key <sec>  S3 secret key (or $JARVY_STORAGE_SECRET_KEY)",
      "  --storage-path-style        force path-style S3 URLs",
      "  --recovery-key <key>        client-side encryption recovery key/passphrase (or $JARVY_RECOVERY_KEY)",
      "  --takeover                  forcibly take over an active cloud lease from an unreachable server",
      "  --force                     overwrite an existing local database during restore",
      "  --include-attachments       pre-download all attachments during restore (default: lazy on-demand)",
    ].join("\n"));
    return;
  }
  if (!["init", "start", "stop", "run", "status", "backup", "restore", "reset-2fa", "reset-password", "unlock-login", "gate-key", "update"].includes(action)) throw new Error(`Unknown server command: ${action}`);
  const dir = option(rest, "--data-dir", defaultDataDir());
  const dataFlag = dir === defaultDataDir() ? "" : ` --data-dir ${dir}`;

  if (action === "backup") return runServerBackup(dir, rest, SERVER_PID);
  if (action === "restore") return runServerRestore(dir, rest, SERVER_PID);
  if (action === "update") return runServerUpdate(dir, rest, SERVER_PID);
  if (action === "reset-password") return runResetPassword(dir, SERVER_PID, dataFlag, optionalOption(rest, "--username"));
  if (action === "unlock-login") return runUnlockLogin(dir, SERVER_PID, dataFlag);
  if (action === "gate-key") { runGateKey(dir, rest.includes("--rotate")); return; }
  if (action === "reset-2fa") {
    const running = runningDaemon(dir, SERVER_PID);
    if (running) throw new Error(`Stop the running Jarvy server first (pid ${running.pid}): jarvy server stop${dataFlag}`);
    const app = await Application.open(dir, { startCloudSync: false });
    try {
      const had = app.account.resetTotpFromCli();
      console.log(had ? "Two-factor authentication has been disabled." : "Two-factor authentication was not enabled.");
    } finally {
      await app.close();
    }
    return;
  }

  if (action === "status") {
    const running = runningDaemon(dir, SERVER_PID);
    const cloudHint = existsSync(cloudConfigPath(dir)) ? `\nCloud config: ${cloudConfigPath(dir)}` : "";
    if (!running) { console.log(`Jarvy server is not running (data: ${resolve(dir)}).${cloudHint}`); return; }
    console.log(`Jarvy server is running at ${running.url} (pid ${running.pid}).\nData: ${resolve(dir)}\nLog: ${daemonLogPath(dir, SERVER_LOG)}${cloudHint}`);
    return;
  }

  if (action === "stop") {
    const result = await stopDaemon(dir, SERVER_PID);
    if (result === "not_running") console.log("Jarvy server is not running.");
    else if (result === "stopped") console.log("Jarvy server stopped.");
    else { console.error(`Jarvy server is still shutting down; check ${daemonLogPath(dir, SERVER_LOG)}`); process.exitCode = 1; }
    return;
  }

  if (action === "start") {
    const { host, port } = listenOptions(rest);
    const running = runningDaemon(dir, SERVER_PID);
    const stopCommand = `jarvy server stop${dataFlag}`;
    if (running) {
      console.log(`Jarvy server is already running at ${running.url} (pid ${running.pid}). Stop it with: ${stopCommand}`);
      return;
    }
    const cloud = loadServerCloud(dir, rest, { persist: true, allowGenerateRecoveryKey: true });
    const app = await Application.open(dir, { ...(cloud ? { cloud, startCloudSync: false } : {}) });
    let allowHttp = false;
    try {
      if (!app.store.account.isInitialized()) await initializeAccount(app.store);
      allowHttp = app.connection.allowHttp();
    } finally {
      await app.close();
    }
    // Strip secrets from daemon argv (already persisted in 0600 cloud.json / cloud-recovery.key) so they never appear in /proc/<pid>/cmdline.
    const secretFlags = new Set(["--storage-secret-key", "--recovery-key", "--api-gate-key"]);
    const childRest: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === "--takeover") continue;
      if (secretFlags.has(arg)) { i++; continue; }
      if ([...secretFlags].some(flag => arg.startsWith(`${flag}=`))) continue;
      childRest.push(arg);
    }
    const started = await startDaemon(process.argv[1]!, ["server", "run", ...childRest], {
      dir, pidFile: SERVER_PID, logFile: SERVER_LOG, label: "Jarvy server",
    });
    console.log(`Jarvy server running in background at ${started.url} (pid ${started.pid}, listening on ${host})`);
    if (cloud) console.log(`Cloud storage: s3://${cloud.bucket}/${cloud.prefix} (endpoint: ${cloud.endpoint})`);
    const notes = reachNotes(host, port, allowHttp);
    for (const line of notes.info) console.log(line);
    console.log(`Log: ${daemonLogPath(dir, SERVER_LOG)}\nStop with: ${stopCommand}`);
    if (notes.warning) console.warn(notes.warning);
    return;
  }

  const cloud = loadServerCloud(dir, rest, { persist: true, allowGenerateRecoveryKey: true });
  let onFenced = () => { process.exitCode = 1; };
  const app = await Application.open(dir, {
    ...(cloud ? { cloud, startCloudSync: action === "run" } : {}),
    onCompromised: () => { onFenced(); },
  });
  const store = app.store;
  if (action === "init") {
    try { await initializeAccount(store); } finally { await app.close(); }
    return;
  }
  try {
    if (!store.account.isInitialized()) await initializeAccount(store);
    const { host, port, url } = listenOptions(rest);
    const sec = securityOptions(rest, dirname(store.path));
    if (sec.tlsOnly && isLoopbackHost(host)) throw new Error("--tls-only requires a non-loopback --host");
    if (sec.localWebPort !== null && sec.localWebPort === port && isLoopbackHost(host)) {
      throw new Error("--local-web-port cannot match --port on loopback");
    }
    const webRoot = join(dirname(fileURLToPath(import.meta.url)), "../web");
    const needsWebAssets = !sec.noWeb || sec.localWebPort !== null;
    if (needsWebAssets && !existsSync(join(webRoot, "index.html"))) throw new Error("Web build missing. Run npm run build first");
    app.connection.setTlsOnly(sec.tlsOnly);
    app.account.setRuntimeSecurityFlags({
      tlsOnly: sec.tlsOnly, noWeb: sec.noWeb, apiGate: sec.apiGate, localWebPort: sec.localWebPort, trustProxy: sec.trustProxy,
    });
    let draining = false;
    const isDraining = () => draining;
    const tls = app.connection.prepare(host, port);
    const server = createJarvyServer(app, sec.noWeb ? null : webRoot, tls, {
      tlsOnly: sec.tlsOnly, noWeb: sec.noWeb, trustProxy: sec.trustProxy, apiGateKey: sec.apiGateKey, isDraining,
    });
    const localWeb = sec.localWebPort !== null
      ? createJarvyServer(app, webRoot, null, { noWeb: false, trustProxy: false, apiGateKey: null, isDraining })
      : null;
    const published = new PublishedListeners(app, tls, host, port, { tlsOnly: sec.tlsOnly, trustProxy: sec.trustProxy });
    const shutdown = createServerShutdown({
      setDraining: value => { draining = value; },
      stopAccepting: () => { server.stopAccepting(); localWeb?.stopAccepting(); published.stopAccepting(); },
      closeServices: opts => app.closeServices(opts),
      closeNetwork: () => { server.close(); localWeb?.close(); published.close(); },
      closeStorage: opts => app.closeStorage(opts),
      removePidFile: () => removePidFile(dir, SERVER_PID),
      respawn: () => respawnServerAfterShutdown(),
    });
    onFenced = () => { process.exitCode = 1; void shutdown.trigger("fencing"); };
    await server.listen(port, host);
    if (localWeb && sec.localWebPort !== null) await localWeb.listen(sec.localWebPort, "127.0.0.1");
    app.start();
    published.start();
    writePidFile(dir, SERVER_PID, { url });
    const modeTags = [sec.noWeb && "no-web", sec.tlsOnly && "tls-only", sec.apiGate && "api-gate", sec.trustProxy && "trust-proxy"].filter(Boolean);
    console.log(`Jarvy server running at ${url} (listening on ${host}, pid ${process.pid}${modeTags.length ? `, ${modeTags.join(", ")}` : ""})`);
    if (sec.apiGatePath) console.log(`Stealth API gate enabled (key stored at ${sec.apiGatePath}; run \`jarvy server gate-key\` to inspect)`);
    if (sec.localWebPort !== null) console.log(`Local-only web UI: http://127.0.0.1:${sec.localWebPort} (accessible via localhost / SSH tunnel)`);
    if (cloud) console.log(`Cloud storage: s3://${cloud.bucket}/${cloud.prefix} (epoch ${app.cloudStatus().epoch ?? 0})`);
    const notes = reachNotes(host, port, app.connection.allowHttp());
    for (const line of notes.info) console.log(line);
    console.log(`Data: ${store.path}`);
    if (notes.warning) console.warn(notes.warning);
    signalDaemonReady({ url });
    app.update.setRestartHandler(() => { void shutdown.trigger("update"); });
    process.on("SIGINT", () => shutdown.handleSignal("SIGINT"));
    process.on("SIGTERM", () => shutdown.handleSignal("SIGTERM"));
  } catch (error) {
    await app.close();
    throw error;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const role = args[0];
  if (!role || role === "help" || role === "--help" || role === "-h") {
    printRootHelp();
    return;
  }
  if (role === "server") return handleServer(args.slice(1));
  if (role === "client") {
    throw new Error('"jarvy client" has moved to the standalone "jarvy-node" CLI. Install with: npm install -g @goodfish/jarvy-node (or use Environments → Add → Compute node).');
  }
  throw new Error(`Unknown command: ${role}. Expected "server" (run \`jarvy --help\`).`);
}

main().catch(error => {
  console.error(`Jarvy: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
