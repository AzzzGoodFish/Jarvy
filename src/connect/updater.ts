import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEVICE_NODE_PATH } from "../contract/device.js";
import { call, type Trust } from "./connector.js";

export type NodeInstallKind = "git" | "standalone";

let cachedBuildId: string | null = null;

export function clientPackageRoot(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function clientInstallKind(): NodeInstallKind {
  const root = clientPackageRoot();
  if (root && (existsSync(resolve(root, ".git")) || existsSync(resolve(root, "../..", ".git")))) return "git";
  return "standalone";
}

/** Content-addressed build ID for standalone `jarvy-node.mjs` (first 8 hex chars of its SHA-256), or `package.json` version in a git checkout. */
export function clientCurrentVersion(): string {
  if (clientInstallKind() === "git") {
    const root = clientPackageRoot();
    if (root) {
      try {
        const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version?: string };
        if (pkg.version) return pkg.version;
      } catch { /* ignore */ }
    }
    return "0.0.0";
  }
  if (cachedBuildId) return cachedBuildId;
  try {
    const scriptPath = realpathSync(fileURLToPath(import.meta.url));
    cachedBuildId = createHash("sha256").update(readFileSync(scriptPath)).digest("hex").slice(0, 8);
    return cachedBuildId;
  } catch {
    return "0.0.0";
  }
}

/** Downloads and atomically replaces the standalone `jarvy-node` bundle served by the paired Jarvy server (A115). */
export async function updateStandaloneNodeBundle(
  server: string,
  trust: Trust,
  token: string,
  checkOnly = false,
): Promise<{ updated: boolean; version: string | null }> {
  const scriptPath = realpathSync(fileURLToPath(import.meta.url));
  const currentSha = createHash("sha256").update(readFileSync(scriptPath)).digest("hex");
  const res = await call(server, trust, "GET", DEVICE_NODE_PATH, {
    headers: { Authorization: `Device ${token}`, "If-None-Match": `"${currentSha}"` },
  });
  const version = typeof res.headers["x-node-version"] === "string" ? res.headers["x-node-version"] : null;
  if (res.status === 304) return { updated: false, version };
  if (res.status !== 200) throw new Error(`Server answered ${res.status} for ${DEVICE_NODE_PATH}`);
  const expectedSha = typeof res.headers["x-node-sha256"] === "string" ? res.headers["x-node-sha256"].trim().toLowerCase() : "";
  const actualSha = createHash("sha256").update(res.body).digest("hex");
  if (expectedSha && actualSha !== expectedSha) throw new Error("Downloaded jarvy-node bundle checksum mismatch");
  if (actualSha === currentSha) return { updated: false, version };
  if (checkOnly) return { updated: true, version };
  const tmp = `${scriptPath}.new.${process.pid}`;
  try {
    await writeFile(tmp, res.body, { mode: 0o755 });
    await chmod(tmp, 0o755);
    await rename(tmp, scriptPath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return { updated: true, version };
}

/** Spawns a fresh detached copy of the current CLI command (used when not supervised by systemd). */
export function respawnDetachedSelf(): void {
  if (process.env.INVOCATION_ID) return; // systemd Restart=always launches the newly installed binary immediately on exit(0).
  const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

export interface ClientAutoUpdaterOptions {
  server: string;
  trust: Trust;
  token: string;
  isIdle: () => boolean;
  onBeforeRestart: () => void;
  log?: (msg: string) => void;
}

/** Idle auto-updater for `jarvy-node` (A113, A115): checks the paired server's `/api/devices/node.mjs` via ETag/SHA-256,
 * skips git checkouts and unchanged bundles (304), waits until idle, and restarts without stopping sandboxes/VMs. */
export class ClientAutoUpdater {
  private timer: NodeJS.Timeout | null = null;
  private waitIdleTimer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;

  constructor(private readonly opts: ClientAutoUpdaterOptions) {}

  start(): void {
    this.stopped = false;
    this.timer = setInterval(() => { void this.check(); }, 4 * 60 * 60 * 1000);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.waitIdleTimer) { clearTimeout(this.waitIdleTimer); this.waitIdleTimer = null; }
  }

  notifyServerVersion(_serverVersion?: string): void {
    if (this.stopped) return;
    void this.check();
  }

  async check(): Promise<void> {
    if (this.stopped || this.running) return;
    if (clientInstallKind() === "git") return;
    this.running = true;
    const log = this.opts.log ?? console.log;
    try {
      const res = await updateStandaloneNodeBundle(this.opts.server, this.opts.trust, this.opts.token, false);
      if (!res.updated) { this.running = false; return; }
      log(`[update] updated jarvy-node${res.version ? ` to v${res.version}` : ""}; waiting for idle before graceful restart...`);
      this.waitUntilIdleAndRestart();
    } catch (error) {
      this.running = false;
      log(`[update] auto-update check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private waitUntilIdleAndRestart(): void {
    if (this.stopped) return;
    if (!this.opts.isIdle()) {
      this.waitIdleTimer = setTimeout(() => this.waitUntilIdleAndRestart(), 2000);
      this.waitIdleTimer.unref();
      return;
    }
    const log = this.opts.log ?? console.log;
    log("[update] node is idle; restarting into new version (running sandboxes/VMs stay alive)...");
    this.opts.onBeforeRestart();
    respawnDetachedSelf();
    setTimeout(() => process.exit(0), 250);
  }
}
