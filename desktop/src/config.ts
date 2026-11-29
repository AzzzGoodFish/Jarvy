import { app, safeStorage } from "electron";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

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
  /** The close-to-tray notice was shown once. */
  theme?: "light" | "dark"; frame?: { background: string; symbol: string; height?: number }; pageFrame?: boolean; closeHint?: boolean;
}

const file = () => join(app.getPath("userData"), "config.json");
let warnedPlaintext = false;

export async function load(): Promise<Config | null> {
  let text: string;
  try { text = await readFile(file(), "utf8"); } catch { return imported(); }
  // A config without an address: the person chose to change it (the first-run page asks again).
  try { const config = JSON.parse(text) as Config; return config.server ? config : null; } catch { return null; }
}

export async function save(config: Config): Promise<void> {
  const dir = dirname(file());
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  const part = `${file()}.part`;
  await writeFile(part, JSON.stringify(config, null, 2), { mode: 0o600 });
  await chmod(part, 0o600).catch(() => {});
  await rename(part, file());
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
