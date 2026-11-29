import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEVICE_NODE_PATH } from "../contract/device.js";
import { compareSemver, type UpdateStatus } from "../contract/update.js";
import { call, type Trust } from "./connector.js";

declare const __JARVY_NODE_VERSION__: string | undefined;

const execFileAsync = promisify(execFile);
export const NODE_PACKAGE_NAME = "@goodfish/jarvy-node";

export type NodeInstallKind = "git" | "npm" | "standalone";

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

export function clientCurrentVersion(): string {
  if (typeof __JARVY_NODE_VERSION__ === "string" && __JARVY_NODE_VERSION__) return __JARVY_NODE_VERSION__;
  const root = clientPackageRoot();
  if (root) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version?: string };
      if (pkg.version) return pkg.version;
    } catch { /* ignore */ }
  }
  return "0.0.0";
}

export function clientInstallKind(): NodeInstallKind {
  const root = clientPackageRoot();
  if (root) {
    if (existsSync(resolve(root, ".git")) || existsSync(resolve(root, "../..", ".git"))) return "git";
    try {
      const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { name?: string };
      if (pkg.name === NODE_PACKAGE_NAME) return "npm";
    } catch { /* ignore */ }
  }
  return "standalone";
}

/** Queries the paired Jarvy server's `/api/system/update` using the device token to learn about releases without needing direct Internet access. */
export async function fetchServerUpdateInfo(server: string, trust: Trust, token: string): Promise<UpdateStatus | null> {
  try {
    const res = await call(server, trust, "GET", "/api/system/update", {
      headers: { Authorization: `Device ${token}` },
    });
    if (res.status !== 200) return null;
    return JSON.parse(res.body.toString("utf8")) as UpdateStatus;
  } catch {
    return null;
  }
}

export async function installNodeNpmVersion(version: string): Promise<void> {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Invalid version: ${version}`);
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["install", "-g", `${NODE_PACKAGE_NAME}@${version}`];
  if (process.env.JARVY_NPM_REGISTRY) args.push(`--registry=${process.env.JARVY_NPM_REGISTRY}`);
  await execFileAsync(npmBin, args, { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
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

/** Idle auto-updater for `jarvy-node` (A113, A115): updates via npm (`@goodfish/jarvy-node`) or standalone
 * server bundle (`/api/devices/node.mjs`), skips git checkouts, waits until idle, and restarts without stopping sandboxes/VMs. */
export class ClientAutoUpdater {
  private timer: NodeJS.Timeout | null = null;
  private waitIdleTimer: NodeJS.Timeout | null = null;
  private running = false;
  private noticedVersion: string | null = null;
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

  notifyServerVersion(serverVersion?: string): void {
    if (this.stopped) return;
    const current = clientCurrentVersion();
    if (serverVersion && current !== "0.0.0" && compareSemver(serverVersion, current) > 0) {
      void this.scheduleUpdate(serverVersion);
      return;
    }
    void this.check();
  }

  async check(): Promise<void> {
    if (this.stopped || this.running) return;
    const kind = clientInstallKind();
    if (kind === "standalone") {
      try {
        const res = await updateStandaloneNodeBundle(this.opts.server, this.opts.trust, this.opts.token, true);
        if (res.updated) await this.scheduleUpdate(res.version ?? "latest");
      } catch { /* ignore transient check error */ }
      return;
    }
    const current = clientCurrentVersion();
    if (current === "0.0.0") return;
    const info = await fetchServerUpdateInfo(this.opts.server, this.opts.trust, this.opts.token);
    if (!info) return;
    const candidate = info.latestVersion && compareSemver(info.latestVersion, info.currentVersion) > 0
      ? info.latestVersion
      : info.currentVersion;
    if (candidate && compareSemver(candidate, current) > 0) {
      await this.scheduleUpdate(candidate);
    }
  }

  private async scheduleUpdate(targetVersion: string): Promise<void> {
    if (this.stopped || this.running) return;
    const log = this.opts.log ?? console.log;
    const kind = clientInstallKind();
    if (kind === "git") {
      if (this.noticedVersion !== targetVersion) {
        this.noticedVersion = targetVersion;
        log(`[update] Jarvy v${targetVersion} is available (running from git checkout; update manually with git pull && npm run build)`);
      }
      return;
    }
    this.running = true;
    try {
      if (kind === "standalone") {
        log(`[update] downloading updated jarvy-node bundle (${targetVersion})...`);
        const res = await updateStandaloneNodeBundle(this.opts.server, this.opts.trust, this.opts.token, false);
        if (!res.updated) { this.running = false; return; }
        log(`[update] updated standalone jarvy-node${res.version ? ` to v${res.version}` : ""}; waiting for idle before graceful restart...`);
      } else {
        log(`[update] installing ${NODE_PACKAGE_NAME}@${targetVersion}...`);
        await installNodeNpmVersion(targetVersion);
        log(`[update] installed ${NODE_PACKAGE_NAME}@${targetVersion}; waiting for idle before graceful restart...`);
      }
      this.waitUntilIdleAndRestart();
    } catch (error) {
      this.running = false;
      log(`[update] auto-update failed: ${error instanceof Error ? error.message : String(error)}`);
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
