import { createInterface } from "node:readline/promises";
import { Application } from "./application.js";
import { runningDaemon } from "../common/daemon.js";
import type { Store } from "./infra/storage/store.js";
import { loadOrCreateApiGateKey, rotateApiGateKey } from "./service/account/gate.js";

/** Interactive account setup and emergency CLI credential recovery commands (A115). */

export function secretPrompt(label: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) throw new Error("Account setup requires an interactive terminal");
  process.stdout.write(label);
  return new Promise((resolvePrompt, reject) => {
    let value = "";
    const done = (result?: string, error?: Error) => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
      if (error) reject(error); else resolvePrompt(result ?? "");
    };
    const onData = (buffer: Buffer) => {
      for (const char of buffer.toString("utf8")) {
        if (char === "\r" || char === "\n") { done(value); return; }
        if (char === "\u0003" || char === "\u0004") { done(undefined, new Error("Setup cancelled")); return; }
        if (char === "\u007f" || char === "\b") { value = value.slice(0, -1); continue; }
        if (char.charCodeAt(0) >= 32) value += char;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", onData);
  });
}

export async function initializeAccount(store: Store): Promise<void> {
  if (store.account.isInitialized()) throw new Error("Account already initialized; existing credentials will not be overwritten");
  if (!process.stdin.isTTY) throw new Error("First run needs a terminal; run `jarvy server init` interactively");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let username: string;
  try { username = (await rl.question("Username (3-64 chars, no spaces): ")).trim(); }
  finally { rl.close(); }
  const password = await secretPrompt("Password (12+ chars, hidden): ");
  const confirm = await secretPrompt("Confirm password (hidden): ");
  if (password !== confirm) throw new Error("Passwords do not match");
  store.account.initialize(username, password);
  console.log(`Account ${username} initialized.`);
}

export async function runResetPassword(dir: string, pidFile: string, dataFlag: string, newUsername?: string): Promise<void> {
  const running = runningDaemon(dir, pidFile);
  if (running) throw new Error(`Stop the running Jarvy server first (pid ${running.pid}): jarvy server stop${dataFlag}`);
  if (!process.stdin.isTTY) throw new Error("Password reset requires an interactive terminal");
  const app = await Application.open(dir, { startCloudSync: false });
  try {
    if (!app.store.account.isInitialized()) throw new Error("Account is not initialized yet; run `jarvy server init` first");
    const current = app.store.account.username() ?? "";
    const targetUser = newUsername ?? current;
    console.log(`Resetting password for account "${targetUser}"${newUsername && newUsername !== current ? ` (renaming from "${current}")` : ""}.`);
    const password = await secretPrompt("New password (12+ chars, hidden): ");
    const confirm = await secretPrompt("Confirm new password (hidden): ");
    if (password !== confirm) throw new Error("Passwords do not match");
    const res = await app.account.resetPasswordFromCli(password, newUsername);
    console.log(`Credentials updated for "${res.username}". Revoked ${res.revokedSessions} active session(s) and cleared login lockouts.`);
  } finally {
    await app.close();
  }
}

export async function runUnlockLogin(dir: string, pidFile: string, dataFlag: string): Promise<void> {
  const running = runningDaemon(dir, pidFile);
  if (running) throw new Error(`Stop the running Jarvy server first (pid ${running.pid}): jarvy server stop${dataFlag}`);
  const app = await Application.open(dir, { startCloudSync: false });
  try {
    const cleared = app.account.unlockLoginFromCli();
    console.log(`Cleared ${cleared} login throttle record(s).`);
  } finally {
    await app.close();
  }
}

export function runGateKey(dir: string, rotate: boolean): void {
  const res = rotate ? rotateApiGateKey(dir) : loadOrCreateApiGateKey(dir);
  console.log(`Stealth API gate key (${res.path}):\n${res.key}`);
  if (rotate) console.log("Restart Jarvy server and update your Desktop client gate key for the new key to take effect.");
}
