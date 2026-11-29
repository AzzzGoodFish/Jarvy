import { existsSync, readFileSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import {
  daemonLogPath, removePidFile, runningDaemon, signalDaemonReady, startDaemon, stopDaemon, writePidFile,
} from "../common/daemon.js";
import { compareSemver } from "../contract/update.js";
import {
  defaultNodeConfigDir, enrollClient, ensureClientPaired, loadClientConfig, pairClient, removeClientConfig,
  runClientForeground,
} from "./client-cli.js";
import {
  clientCurrentVersion, clientInstallKind, fetchServerUpdateInfo, installNodeNpmVersion, NODE_PACKAGE_NAME,
  updateStandaloneNodeBundle,
} from "./updater.js";

const NODE_PID = "node.pid";
const NODE_LOG = "node.log";
const LOG_PREFIX = "jarvy-node: ";

const VALUE_FLAGS = [
  "--config-dir", "--server", "--token", "--fingerprint", "--name",
  "--sandbox-image", "--max-sandboxes", "--idle-pause-min", "--idle-reclaim-min",
  "--version", "-n",
];

function optionalOption(args: string[], flag: string): string | undefined {
  const inline = args.find(arg => arg.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("-")) throw new Error(`${flag} needs a value`);
  return value;
}

function positional(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (VALUE_FLAGS.includes(arg)) { i++; continue; }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return undefined;
}

function positiveInt(raw: string | undefined, flag: string): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
  return n;
}

function printHelp(): void {
  console.log([
    `jarvy-node v${clientCurrentVersion()} — Jarvy compute node CLI (Docker + KVM/libvirt sandboxes & host access)`,
    "",
    "Usage: jarvy-node <command> [options]",
    "",
    "Commands:",
    "  join   <server-url> --token <token>  Pair with a one-time token and start in the background",
    "  login  <server-url>                  Pair interactively with Jarvy owner credentials",
    "  start  [server-url]                  Start the node in the background (alias: on)",
    "  stop                                 Stop the background node (alias: off)",
    "  run    [server-url]                  Run the node in the foreground (Ctrl+C stops)",
    "  status                               Show node status, paired server, and log path",
    "  logs   [-n <lines>] [-f]             Show or follow the background node log",
    "  logout                               Stop the node and remove local pairing credentials",
    "  update [--check] [--version <ver>]   Check for or install the latest jarvy-node release",
    "",
    "Options:",
    "  --server <url>            Jarvy server URL (alternative to positional <server-url>)",
    "  --token <token>           One-time pairing token from Jarvy Environments → Add → Compute node",
    "  --fingerprint <sha256>    Expected SHA-256 fingerprint of Jarvy's self-signed root CA",
    "  --name <name>             Display name for this node (default: hostname)",
    "  --config-dir <path>       Config directory (default: ~/.config/jarvy-node or $JARVY_NODE_DIR)",
    "  --sandbox-image <image>   Default Docker image for sandboxes (default: jarvy-computer or ubuntu:24.04)",
    "  --max-sandboxes <n>       Maximum concurrent running sandboxes on this node (default: 8)",
    "  --idle-pause-min <min>    Warm-pause idle sandboxes after N minutes (default: 30)",
    "  --idle-reclaim-min <min>  Reclaim paused sandboxes after N minutes (default: 1440)",
    "  --no-start                With `join`: save pairing without starting the background daemon",
    "  --no-auto-update          Disable idle background auto-updates",
    "  --reset                   Ignore existing pairing and pair again",
    "  -v, --version             Print jarvy-node version",
  ].join("\n"));
}

async function handleLogs(dir: string, rest: string[]): Promise<void> {
  const path = daemonLogPath(dir, NODE_LOG);
  if (!existsSync(path)) {
    console.log(`No log file yet (${path}).`);
    return;
  }
  const linesCount = positiveInt(optionalOption(rest, "-n"), "-n") ?? 50;
  const follow = rest.includes("-f") || rest.includes("--follow");
  const initial = readFileSync(path, "utf8").split("\n");
  if (initial.at(-1) === "") initial.pop();
  const tail = initial.slice(-linesCount);
  if (tail.length) process.stdout.write(`${tail.join("\n")}\n`);
  if (!follow) return;

  let offset = statSync(path).size;
  let reading = false;
  await new Promise<void>(resolveFollow => {
    const poll = async () => {
      if (reading) return;
      reading = true;
      try {
        const size = statSync(path).size;
        if (size < offset) offset = 0;
        if (size <= offset) return;
        const fh = await open(path, "r");
        try {
          const buf = Buffer.alloc(size - offset);
          const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
          offset += bytesRead;
          if (bytesRead > 0) process.stdout.write(buf.subarray(0, bytesRead));
        } finally {
          await fh.close();
        }
      } catch { /* ignore transient rotation */ }
      finally { reading = false; }
    };
    const timer = setInterval(() => { void poll(); }, 400);
    const stop = () => { clearInterval(timer); resolveFollow(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function fetchNpmLatestVersion(): Promise<string> {
  const registry = (process.env.JARVY_NPM_REGISTRY || "https://registry.npmjs.org").replace(/\/+$/, "");
  const res = await fetch(`${registry}/${encodeURIComponent(NODE_PACKAGE_NAME)}/latest`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Registry answered ${res.status} for ${NODE_PACKAGE_NAME}`);
  const data = await res.json() as { version?: string };
  if (!data.version) throw new Error("Registry response did not include a version");
  return data.version;
}

async function handleUpdate(dir: string, rest: string[]): Promise<void> {
  const checkOnly = rest.includes("--check");
  const explicitVer = optionalOption(rest, "--version")?.trim();
  const current = clientCurrentVersion();
  const kind = clientInstallKind();
  const saved = await loadClientConfig(dir);

  if (kind === "git") {
    throw new Error(`jarvy-node v${current} is running from a git checkout. Update with: git pull && npm run build`);
  }

  if (kind === "standalone") {
    if (!saved) throw new Error("Not paired yet; run `jarvy-node join <server-url> --token <token>` first.");
    const result = await updateStandaloneNodeBundle(saved.server, { ca: saved.ca }, saved.token, checkOnly);
    if (!result.updated) {
      console.log(`jarvy-node is already up to date (v${current}).`);
      return;
    }
    const label = result.version ? `v${result.version}` : "the latest server bundle";
    if (checkOnly) {
      console.log(`Update available: ${label} (current: v${current}). Run \`jarvy-node update\` to install.`);
      return;
    }
    console.log(`Updated standalone jarvy-node to ${label}.`);
  } else {
    let target = explicitVer;
    if (!target && saved) {
      const info = await fetchServerUpdateInfo(saved.server, { ca: saved.ca }, saved.token);
      if (info) {
        target = info.latestVersion && compareSemver(info.latestVersion, info.currentVersion) > 0
          ? info.latestVersion
          : info.currentVersion;
      }
    }
    if (!target) target = await fetchNpmLatestVersion();
    const newer = current === "0.0.0" || compareSemver(target, current) > 0;
    if (!explicitVer && !newer) {
      console.log(`jarvy-node is already up to date (v${current}).`);
      return;
    }
    if (checkOnly) {
      console.log(`Update available: v${target} (current: v${current}). Run \`jarvy-node update\` to install.`);
      return;
    }
    console.log(`Installing ${NODE_PACKAGE_NAME}@${target} (current: v${current})...`);
    await installNodeNpmVersion(target);
    console.log(`Installed ${NODE_PACKAGE_NAME}@${target}.`);
  }

  const running = runningDaemon(dir, NODE_PID);
  if (running) {
    console.log(`Stopping running jarvy-node (pid ${running.pid}; active sandboxes/VMs stay alive)...`);
    await stopDaemon(dir, NODE_PID, 30_000);
    console.log("Stopped cleanly. Start it again with `jarvy-node start` or let systemd restart it.");
  }
}

function buildRunChildArgs(dir: string, opts: {
  sandboxImage?: string; maxSandboxes?: number; idlePauseMin?: number; idleReclaimMin?: number; noAutoUpdate?: boolean;
}): string[] {
  const args = ["run", "--config-dir", dir];
  if (opts.sandboxImage) args.push("--sandbox-image", opts.sandboxImage);
  if (opts.maxSandboxes) args.push("--max-sandboxes", String(opts.maxSandboxes));
  if (opts.idlePauseMin) args.push("--idle-pause-min", String(opts.idlePauseMin));
  if (opts.idleReclaimMin) args.push("--idle-reclaim-min", String(opts.idleReclaimMin));
  if (opts.noAutoUpdate) args.push("--no-auto-update");
  return args;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const rawAction = args[0];
  const rest = args.slice(1);
  if (!rawAction || rawAction === "help" || rawAction === "--help" || rawAction === "-h" || rest.includes("--help") || rest.includes("-h")) {
    printHelp();
    return;
  }
  if (rawAction === "--version" || rawAction === "-v" || rawAction === "version") {
    console.log(clientCurrentVersion());
    return;
  }

  const action = rawAction === "on" ? "start" : rawAction === "off" ? "stop" : rawAction;
  if (!["join", "login", "start", "stop", "run", "status", "logs", "logout", "update"].includes(action)) {
    throw new Error(`Unknown command: ${rawAction}. Run \`jarvy-node --help\` for usage.`);
  }

  const dir = optionalOption(rest, "--config-dir") ?? defaultNodeConfigDir();
  if (action === "logs") return handleLogs(dir, rest);
  if (action === "update") return handleUpdate(dir, rest);

  const serverArg = optionalOption(rest, "--server") ?? positional(rest);
  const token = optionalOption(rest, "--token");
  const fingerprint = optionalOption(rest, "--fingerprint");
  const name = optionalOption(rest, "--name");
  const reset = rest.includes("--reset");
  const noStart = rest.includes("--no-start");
  const noAutoUpdate = rest.includes("--no-auto-update");
  const sandboxImage = optionalOption(rest, "--sandbox-image");
  const maxSandboxes = positiveInt(optionalOption(rest, "--max-sandboxes"), "--max-sandboxes");
  const idlePauseMin = positiveInt(optionalOption(rest, "--idle-pause-min"), "--idle-pause-min");
  const idleReclaimMin = positiveInt(optionalOption(rest, "--idle-reclaim-min"), "--idle-reclaim-min");
  const configFlag = dir === defaultNodeConfigDir() ? "" : ` --config-dir ${dir}`;
  const stopCommand = `jarvy-node stop${configFlag}`;

  if (action === "join") {
    if (!serverArg || !token) {
      throw new Error("Usage: jarvy-node join <server-url> --token <token> [--fingerprint <sha256>] [--name <name>]");
    }
    const existing = runningDaemon(dir, NODE_PID);
    if (existing) {
      console.log(`Stopping existing jarvy-node (pid ${existing.pid}) before re-enrolling...`);
      const stopped = await stopDaemon(dir, NODE_PID);
      if (stopped === "still_running") throw new Error(`jarvy-node is still shutting down; check ${daemonLogPath(dir, NODE_LOG)}`);
    }
    await enrollClient(dir, {
      server: serverArg,
      token,
      fingerprint,
      name,
      sandboxImage,
      maxContainers: maxSandboxes,
      idlePauseMin,
      idleReclaimMin,
    });
    if (noStart) {
      console.log(`Paired cleanly. Start anytime with: jarvy-node start${configFlag}`);
      return;
    }
    const started = await startDaemon(process.argv[1]!, buildRunChildArgs(dir, { sandboxImage, maxSandboxes, idlePauseMin, idleReclaimMin, noAutoUpdate }), {
      dir, pidFile: NODE_PID, logFile: NODE_LOG, label: "jarvy-node", logPrefix: LOG_PREFIX,
    });
    console.log(`jarvy-node running in background as "${started.name ?? "node"}" → ${started.url} (pid ${started.pid})`);
    console.log(`Log: ${daemonLogPath(dir, NODE_LOG)}\nStop with: ${stopCommand}`);
    return;
  }

  if (action === "login") {
    if (!serverArg) throw new Error("Usage: jarvy-node login <server-url> [--name <name>] [--config-dir <path>]");
    await pairClient(dir, serverArg, name);
    return;
  }

  if (action === "status") {
    const running = runningDaemon(dir, NODE_PID);
    const saved = await loadClientConfig(dir);
    if (!running) {
      console.log(saved
        ? `jarvy-node is not running (paired as "${saved.name}" → ${saved.server}, config: ${resolve(dir)}).`
        : `jarvy-node is not running (not paired, config: ${resolve(dir)}).`);
      return;
    }
    console.log(`jarvy-node is running as "${running.name ?? saved?.name ?? "unknown"}" → ${running.url} (pid ${running.pid}).\nConfig: ${resolve(dir)}\nLog: ${daemonLogPath(dir, NODE_LOG)}`);
    return;
  }

  if (action === "stop") {
    const result = await stopDaemon(dir, NODE_PID);
    if (result === "not_running") console.log("jarvy-node is not running.");
    else if (result === "stopped") console.log("jarvy-node stopped.");
    else { console.error(`jarvy-node is still shutting down; check ${daemonLogPath(dir, NODE_LOG)}`); process.exitCode = 1; }
    return;
  }

  if (action === "logout") {
    const stopped = await stopDaemon(dir, NODE_PID);
    if (stopped === "still_running") throw new Error(`jarvy-node is still shutting down; check ${daemonLogPath(dir, NODE_LOG)}`);
    const removed = await removeClientConfig(dir);
    console.log(removed
      ? "Logged out and removed local pairing credentials. You can also unpair this node on Jarvy's Environments page."
      : "No local pairing credentials found.");
    return;
  }

  if (action === "start") {
    const running = runningDaemon(dir, NODE_PID);
    if (running) {
      console.log(`jarvy-node is already running as "${running.name ?? "node"}" → ${running.url} (pid ${running.pid}). Stop it with: ${stopCommand}`);
      return;
    }
    await ensureClientPaired(dir, { server: serverArg, name, reset });
    const started = await startDaemon(process.argv[1]!, buildRunChildArgs(dir, { sandboxImage, maxSandboxes, idlePauseMin, idleReclaimMin, noAutoUpdate }), {
      dir, pidFile: NODE_PID, logFile: NODE_LOG, label: "jarvy-node", logPrefix: LOG_PREFIX,
    });
    console.log(`jarvy-node running in background as "${started.name ?? "node"}" → ${started.url} (pid ${started.pid})`);
    console.log(`Log: ${daemonLogPath(dir, NODE_LOG)}\nStop with: ${stopCommand}`);
    return;
  }

  const saved = await ensureClientPaired(dir, { server: serverArg, name, reset });
  writePidFile(dir, NODE_PID, { url: saved.server, name: saved.name });
  console.log(`jarvy-node connecting as "${saved.name}" → ${saved.server} (pid ${process.pid})`);
  await runClientForeground({
    dir,
    saved,
    autoUpdate: !noAutoUpdate,
    sandbox: {
      ...(sandboxImage ? { image: sandboxImage } : {}),
      ...(maxSandboxes ? { maxContainers: maxSandboxes } : {}),
      ...(idlePauseMin ? { idlePauseMs: idlePauseMin * 60_000 } : {}),
      ...(idleReclaimMin ? { idleReclaimMs: idleReclaimMin * 60_000 } : {}),
    },
    onReady: meta => signalDaemonReady(meta),
    onStop: () => removePidFile(dir, NODE_PID),
  });
}

main().catch(error => {
  console.error(`${LOG_PREFIX}${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
