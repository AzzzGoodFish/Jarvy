import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scryptSync, randomBytes } from "node:crypto";

import { evaluatePasswordStrength, validateUsername } from "../.test-dist/contract/security.js";
import { Store } from "../.test-dist/server/infra/storage/store.js";
import { AccountService } from "../.test-dist/server/service/account/service.js";
import { LoginThrottle, SOFT_LOCK_MS, HARD_LOCK_MS, SEVERE_LOCK_MS } from "../.test-dist/server/service/account/throttle.js";
import { totpAt, buildOtpAuthUri, renderQrSvg } from "../.test-dist/server/service/account/totp.js";
import { clientIpFromIncoming, isEncryptedRequest, IpRateLimiter } from "../.test-dist/server/api/middleware/rate-limit.js";
import { rateLimitBucketKey } from "../.test-dist/server/shared/net.js";
import { describeClient, resolveIpLocation } from "../.test-dist/server/service/account/session-meta.js";

function withTempAccount(fn) {
  return async () => {
    const prevGeo = process.env.JARVY_DISABLE_GEOIP;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.JARVY_DISABLE_GEOIP = "1";
    const dir = mkdtempSync(join(tmpdir(), "jarvy-sec-test-"));
    process.env.XDG_CONFIG_HOME = join(dir, "xdg");
    const store = new Store(dir);
    try {
      store.account.initialize("owner_sec", "StrongPass!2026#A");
      const account = new AccountService(store, "testinst");
      await fn({ store, account, dir });
    } finally {
      store.close();
      if (prevGeo === undefined) delete process.env.JARVY_DISABLE_GEOIP; else process.env.JARVY_DISABLE_GEOIP = prevGeo;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("password policy rejects weak/short/username-containing passwords and accepts strong ones", () => {
  assert.equal(evaluatePasswordStrength("12345678", "owner").valid, false);
  assert.equal(evaluatePasswordStrength("password1234", "owner").valid, false);
  assert.equal(evaluatePasswordStrength("aaaaaaaaaaaa", "owner").valid, false);
  assert.equal(evaluatePasswordStrength("MyOwnerPass!2026", "owner").valid, false);
  assert.equal(evaluatePasswordStrength("alllowercaseonly", "owner").valid, false);
  assert.equal(evaluatePasswordStrength("StrongPass!2026", "owner").valid, true);
  assert.equal(evaluatePasswordStrength("correct horse battery 99", "owner").valid, true);
  assert.equal(validateUsername("ab").ok, false);
  assert.equal(validateUsername("bad user").ok, false);
  assert.equal(validateUsername("good_owner").ok, true);
});

test("F1 & F2: 2FA cannot be overwritten while active and fails closed if secret fails decryption", withTempAccount(async ({ store, account }) => {
  const login = await account.login("owner_sec", "StrongPass!2026#A", { ip: "198.51.100.5", userAgent: "Chrome/130 Windows NT" });
  assert.equal(login.type, "success");

  const setup = account.beginTotpSetup("198.51.100.5");
  const step = Math.floor(Date.now() / 1000 / 30);
  const enabled = await account.enableTotp("StrongPass!2026#A", totpAt(setup.secret, step), login.token, "198.51.100.5");
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.recoveryCodes.length, 8);
  // F7: 80-bit recovery codes formatted XXXX-XXXX-XXXX-XXXX and stored sealed with enc:v1:
  assert.match(enabled.recoveryCodes[0], /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.ok(store.settings.get("account_totp_recovery")?.startsWith("enc:v1:"));

  // F1: Cannot call beginTotpSetup or enableTotp while 2FA is already enabled
  assert.throws(() => account.beginTotpSetup("198.51.100.5"), /already enabled/i);
  await assert.rejects(() => account.enableTotp("StrongPass!2026#A", "000000", login.token, "198.51.100.5"), /already enabled/i);

  // Recovery code login works once and audits recovery_code_used
  const rcLogin = await account.login("owner_sec", "StrongPass!2026#A", { ip: "198.51.100.6" }, enabled.recoveryCodes[0]);
  assert.equal(rcLogin.type, "success");
  const rcReuse = await account.login("owner_sec", "StrongPass!2026#A", { ip: "198.51.100.6" }, enabled.recoveryCodes[0]);
  assert.equal(rcReuse.type, "totp_invalid");

  // F2: Corrupt sealed TOTP secret -> must fail CLOSED, never fall back to password-only!
  store.settings.set("account_totp_secret", "enc:v1:corruptedciphertext");
  assert.equal(account.totpEnabled(), true);
  assert.equal(account.totpHealthy(), false);
  const bypassAttempt = await account.login("owner_sec", "StrongPass!2026#A", { ip: "198.51.100.7" });
  assert.equal(bypassAttempt.type, "totp_required");
  const codeAttempt = await account.login("owner_sec", "StrongPass!2026#A", { ip: "198.51.100.7" }, "123456");
  assert.equal(codeAttempt.type, "totp_invalid");
  const events = store.security.recentEvents(20);
  assert.ok(events.some(e => e.kind === "totp_decrypt_failed"));
}));

test("F3 & F9: 3-tier brute-force lockout reaches 60m hard and 24h severe lock, while loopback is exempt from global spray", withTempAccount(async ({ store, account }) => {
  const throttle = new LoginThrottle(store.security);
  let now = 1_700_000_000_000;
  const attacker = "203.0.113.42";

  // 6 failures -> 15m soft lock
  for (let i = 0; i < 6; i++) throttle.recordLoginFailure(attacker, now);
  const softSec = throttle.checkLoginLocked(attacker, now + 1000);
  assert.ok(softSec >= Math.floor(SOFT_LOCK_MS / 1000) - 2);

  // Advance just past 15m soft lock: counter MUST NOT reset!
  now += SOFT_LOCK_MS + 1000;
  assert.equal(throttle.checkLoginLocked(attacker, now), 0);

  // 6 more failures (total 12) -> 60m hard lock (previously unreachable dead code!)
  for (let i = 0; i < 6; i++) {
    throttle.recordLoginFailure(attacker, now);
    now += SOFT_LOCK_MS + 1000;
  }
  const hardRow = store.security.getThrottle(`ip:${attacker}`);
  assert.equal(hardRow.attempts, 12);
  assert.ok(hardRow.lockedUntil >= (now - SOFT_LOCK_MS - 1000) + HARD_LOCK_MS);

  // 8 more failures (total 20) -> 24h severe lock
  now = hardRow.lockedUntil + 1000;
  for (let i = 0; i < 8; i++) {
    throttle.recordLoginFailure(attacker, now);
    now += HARD_LOCK_MS + 1000;
  }
  const severeRow = store.security.getThrottle(`ip:${attacker}`);
  assert.equal(severeRow.attempts, 20);
  assert.ok(severeRow.lockedUntil >= (now - HARD_LOCK_MS - 1000) + SEVERE_LOCK_MS);

  // Global lockout triggered by 20 public failures blocks another public IP, but NOT 127.0.0.1
  assert.ok(throttle.checkLoginLocked("198.51.100.99", severeRow.updatedAt + 1000) > 0);
  assert.equal(throttle.checkLoginLocked("127.0.0.1", severeRow.updatedAt + 1000), 0);

  // CLI unlock clears all lockouts
  const cleared = account.unlockLoginFromCli();
  assert.ok(cleared >= 2);
  assert.equal(throttle.checkLoginLocked("198.51.100.99", severeRow.updatedAt + 1000), 0);
}));

test("F4 & F10 & F13: X-Forwarded-For uses rightmost untrusted hop, IPv6 /64 bucketing, and X-Forwarded-Proto", () => {
  const reqSpoofed = {
    socket: { remoteAddress: "::ffff:127.0.0.1" },
    headers: {
      "x-forwarded-for": "192.0.2.9, 198.51.100.10, 10.0.0.5",
      "x-forwarded-proto": "https",
    },
  };
  assert.equal(clientIpFromIncoming(reqSpoofed, true), "198.51.100.10");
  assert.equal(clientIpFromIncoming(reqSpoofed, false), "127.0.0.1");
  assert.equal(isEncryptedRequest(reqSpoofed, true), true);
  assert.equal(isEncryptedRequest(reqSpoofed, false), false);

  // Untrusted direct peer cannot spoof X-Forwarded-For or X-Forwarded-Proto
  const reqDirectPublic = {
    socket: { remoteAddress: "203.0.113.88" },
    headers: { "x-forwarded-for": "192.0.2.1", "x-forwarded-proto": "https" },
  };
  assert.equal(clientIpFromIncoming(reqDirectPublic, true), "203.0.113.88");
  assert.equal(isEncryptedRequest(reqDirectPublic, true), false);

  // IPv6 /64 bucketing prevents rotation bypass
  assert.equal(rateLimitBucketKey("2001:db8:abcd:1234::1"), "2001:0db8:abcd:1234::/64");
  assert.equal(rateLimitBucketKey("2001:db8:abcd:1234:ffff:ffff:ffff:9999"), "2001:0db8:abcd:1234::/64");
  const limiter = new IpRateLimiter({ maxPerWindow: 2, windowMs: 60_000, burst: 2 });
  assert.equal(limiter.take("2001:db8:abcd:1234::1", 1000), 0);
  assert.equal(limiter.take("2001:db8:abcd:1234::2", 1000), 0);
  assert.ok(limiter.take("2001:db8:abcd:1234::3", 1000) > 0);
});

test("F5, F6, F8, F11, F12: credential rotation, WS revocation pub-sub, legacy hash upgrade, session metadata & partitioned audit", withTempAccount(async ({ store, account }) => {
  // Simulate legacy N=16384 raw hex hash -> verify transparent upgrade to scrypt$32768$8$1$... on login
  const legacySalt = randomBytes(16).toString("hex");
  const legacyHash = scryptSync("StrongPass!2026#A", Buffer.from(legacySalt, "hex"), 64).toString("hex");
  store.db.prepare("UPDATE account SET password_salt=?, password_hash=? WHERE id=1").run(legacySalt, legacyHash);

  const s1 = await account.login("owner_sec", "StrongPass!2026#A", {
    ip: "198.51.100.10", userAgent: "Mozilla/5.0 (Windows NT 10.0) Electron/34.0 Jarvy-Desktop", host: "203.0.113.10",
  });
  assert.equal(s1.type, "success");
  const upgraded = store.db.prepare("SELECT password_hash FROM account WHERE id=1").get().password_hash;
  assert.ok(upgraded.startsWith("scrypt$32768$8$1$"), "legacy hash should transparently upgrade on login");

  // F12: Oversized password rejected immediately without throwing
  const huge = await account.login("owner_sec", "A".repeat(40_000), { ip: "198.51.100.11" });
  assert.equal(huge.type, "invalid");

  // Rich session metadata + IP change detection
  const s2 = await account.login("owner_sec", "StrongPass!2026#A", {
    ip: "127.0.0.1", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/131.0", host: "localhost:8080",
  });
  assert.equal(s2.type, "success");
  assert.equal(describeClient("Mozilla/5.0 (Windows NT 10.0) Electron/34.0"), "Jarvy Desktop · Windows");
  assert.equal(await resolveIpLocation("127.0.0.1"), "Localhost");
  assert.equal(await resolveIpLocation("192.168.1.5"), "Local Network (LAN)");

  assert.equal(account.authenticated(s1.token, { ip: "198.51.100.99" }), true);
  const status = account.securityStatus(s1.token);
  assert.equal(status.username, "owner_sec");
  assert.equal(status.sessions.length, 2);
  const cur = status.sessions.find(s => s.current);
  assert.equal(cur.ipChanged, true);
  assert.equal(cur.loginIp, "198.51.100.10");
  assert.equal(cur.lastIp, "198.51.100.99");

  // F6: Revocation listener receives revoked token hashes on password & username change
  const revokedHashes = [];
  const unsub = account.onSessionsRevoked(set => { for (const h of set) revokedHashes.push(h); });
  const changed = await account.changePassword("StrongPass!2026#A", "NextStrong!2026#B", undefined, s1.token, { ip: "198.51.100.99" });
  assert.equal(changed.revokedOtherSessions, 1);
  assert.equal(account.authenticated(s2.token), false);
  assert.equal(account.authenticated(s1.token), false);
  assert.equal(account.authenticated(changed.token), true);
  assert.ok(revokedHashes.includes(account.sessionTokenHash(s2.token)));
  unsub();

  const renamed = await account.changeUsername("NextStrong!2026#B", "new_owner_99", undefined, changed.token, { ip: "198.51.100.99" });
  assert.equal(renamed.username, "new_owner_99");
  assert.equal(account.identity().username, "new_owner_99");

  // F11: Partitioned audit log preserves critical events even under 260 noisy rate_limited floods
  for (let i = 0; i < 260; i++) store.security.recordEvent("rate_limited", "203.0.113.1", `spam ${i}`);
  const allEvents = store.security.recentEvents(500);
  assert.ok(allEvents.some(e => e.kind === "password_changed"), "critical audit events must survive probe floods");
  assert.ok(allEvents.some(e => e.kind === "username_changed"));

  // F15: Long Unicode username generates QR SVG without crashing
  const uri = buildOtpAuthUri("Jarvy", "超级无敌特别长的中文用户名测试🎉".repeat(3), "JBSWY3DPEHPK3PXP");
  assert.ok(renderQrSvg(uri).startsWith("<svg "));
}));
