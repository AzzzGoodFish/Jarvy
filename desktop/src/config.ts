import { app, safeStorage } from "electron";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Saved normal window geometry plus maximized state, restored on next launch. */
export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

/** What the client keeps (A96/A117), in its own folder: which Jarvy, the root certificate it accepted,
 * optional Stealth API Gate key, and the computer's token, encrypted by the OS keyring (`safeStorage`). */
export interface Config {
  server: string;
  /** Jarvy's root certificate (PEM), accepted by its fingerprint; null uses system CA verification. */
  ca: string | null;
  /** Optional Stealth API Gate key (`--api-gate`), sealed with `safeStorage`. */
  gateKey?: string;
  /** The computer's token, sealed with `safeStorage`. */
  token?: string;
  /** The computer's registered device environment id on Jarvy (A106). */
  deviceId?: string;
  /** Preferred localhost port for DesktopBridge so origin-scoped localStorage persists across restarts. */
  bridgePort?: number;
  /** Last normal window geometry and maximized state. */
  window?: WindowState;
  /** The close-to-tray notice was shown once. */
  theme?: "light" | "dark"; frame?: { background: string; symbol: string; height?: number }; pageFrame?: boolean; closeHint?: boolean;
}

const file = () => join(app.getPath("userData"), "config.json");
let warnedPlaintext = false;
let writeQueue: Promise<void> = Promise.resolve();

export async function load(): Promise<Config | null> {
  let text: string;
  try { text = await readFile(file(), "utf8"); } catch { return imported(); }
  // A config without an address: the person chose to change it (the first-run page asks again).
  try { const config = JSON.parse(text) as Config; return config.server ? config : null; } catch { return null; }
}

/** Serialized atomic config write so concurrent theme/window updates never collide on Windows. */
export function save(config: Config): Promise<void> {
  const payload = JSON.stringify(config, null, 2);
  const run = writeQueue.catch(() => {}).then(async () => {
    const target = file(), dir = dirname(target);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => {});
    const part = `${target}.part`;
    await writeFile(part, payload, { mode: 0o600 });
    await chmod(part, 0o600).catch(() => {});
    await rename(part, target);
  });
  writeQueue = run;
  return run;
}

/** Synchronous atomic config flush used on `before-quit` so final window bounds are never lost on exit. */
export function saveSync(config: Config): void {
  const target = file(), dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* ignore on Windows */ }
  const part = `${target}.part`;
  writeFileSync(part, JSON.stringify(config, null, 2), { mode: 0o600 });
  try { chmodSync(part, 0o600); } catch { /* ignore on Windows */ }
  renameSync(part, target);
}

export const seal = (secret: string) => {
  if (safeStorage.isEncryptionAvailable()) {
    return `v1:${safeStorage.encryptString(secret).toString("base64")}`;
  }
  if (!warnedPlaintext) {
    warnedPlaintext = true;
    console.warn("[desktop] OS secure storage (safeStorage) unavailable; credentials stored in 0600 config.json");
  }
  return `plain:${secret}`;
};

export function unseal(sealed: string | undefined): string | null {
  if (!sealed) return null;
  if (sealed.startsWith("plain:")) return sealed.slice(6);
  try { return safeStorage.decryptString(Buffer.from(sealed.slice(3), "base64")); } catch { return null; }
}

/** A computer the command-line connector registered already: the client goes on with the same Jarvy, root and token,
 * so it isn't registered twice (fish m3185). */
function imported(): Config | null {
  const folder = process.platform === "win32" ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Jarvy", "connector")
    : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "jarvy-connector");
  const path = join(folder, "device.json");
  if (!existsSync(path)) return null;
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as { server?: string; token?: string; ca?: string | null };
    if (!saved.server || !saved.token) return null;
    return { server: saved.server, ca: saved.ca ?? null, token: seal(saved.token) };
  } catch { return null; }
}
