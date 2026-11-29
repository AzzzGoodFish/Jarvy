import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import type { AccountService, RequestMeta } from "../../service/account/service.js";
import type { ApiEnv } from "../context.js";
import { jsonBody, readJson } from "../middleware/body.js";
import { clientIp, IpRateLimiter, isEncryptedRequest } from "../middleware/rate-limit.js";

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The session cookie's name. Browsers scope cookies by host, not port: instances on one host need distinct names or
 * logging into one overwrites the other's session. HTTPS has a name of its own (A51): a plain-HTTP page may not
 * overwrite a Secure cookie of the same name, so signing in over HTTP after HTTPS would silently keep failing. */
export const sessionCookieName = (instance: string, secure: boolean) => secure ? `jarvy_session_${instance}_tls` : `jarvy_session_${instance}`;

export function installAuthentication(api: Hono<ApiEnv>, account: AccountService, trustProxy = false) {
  const isSecure = (c: Context<ApiEnv>) => isEncryptedRequest(c.env.incoming, trustProxy);
  const cookie = (c: Context<ApiEnv>) => sessionCookieName(account.instance, isSecure(c));
  const setSessionCookie = (c: Context<ApiEnv>, value: string, maxAge: number) => {
    setCookie(c, cookie(c), value, { httpOnly: true, sameSite: "Strict", path: "/", maxAge, secure: isSecure(c) });
  };
  const reqMeta = (c: Context<ApiEnv>): RequestMeta => ({
    ip: clientIp(c, trustProxy),
    userAgent: c.req.header("user-agent") ?? "",
    host: c.req.header("host") ?? "",
  });

  const unauthProbeLimiter = new IpRateLimiter({ maxPerWindow: 60, windowMs: 60_000, burst: 25 });
  const loginLimiter = new IpRateLimiter({ maxPerWindow: 20, windowMs: 60_000, burst: 10 });
  const securityMutationLimiter = new IpRateLimiter({ maxPerWindow: 15, windowMs: 60_000, burst: 8 });

  const checkSecurityMutationRate = (c: Context<ApiEnv>): RequestMeta => {
    const meta = reqMeta(c);
    const retrySec = securityMutationLimiter.take(meta.ip);
    if (retrySec > 0) {
      c.header("Retry-After", String(retrySec));
      account.audit("rate_limited", meta.ip, `${c.req.method} ${c.req.path}`);
      throw new HTTPException(429, { message: "Too many security requests; try again later" });
    }
    return meta;
  };

  api.post("/login", jsonBody, async c => {
    const meta = reqMeta(c);
    const retrySec = loginLimiter.take(meta.ip);
    if (retrySec > 0) {
      c.header("Retry-After", String(retrySec));
      account.audit("rate_limited", meta.ip, "POST /api/login");
      throw new HTTPException(429, { message: "Too many login attempts; try again later" });
    }
    const input = await readJson(c);
    const result = await account.login(input.username, input.password, meta, input.totp);
    if (result.type === "limited") {
      c.header("Retry-After", String(result.retryAfterSec));
      throw new HTTPException(429, { message: "Too many login attempts; try again later" });
    }
    if (result.type === "totp_required") {
      if (result.delayMs > 0) await delay(result.delayMs);
      return c.json({ error: "Two-factor authentication code required", code: "totp_required" }, 401);
    }
    if (result.type === "totp_invalid") {
      if (result.delayMs > 0) await delay(result.delayMs);
      return c.json({ error: "Invalid verification code", code: "totp_invalid" }, 401);
    }
    if (result.type === "invalid") {
      if (result.delayMs > 0) await delay(result.delayMs);
      throw new HTTPException(401, { message: "Invalid username or password" });
    }
    setSessionCookie(c, result.token, 7 * 24 * 60 * 60);
    return c.json({ username: result.username });
  });

  api.use("*", async (c, next) => {
    const token = getCookie(c, cookie(c));
    const ip = clientIp(c, trustProxy);
    const userAgent = c.req.header("user-agent") ?? "";
    if (!account.authenticated(token, { ip, userAgent })) {
      const retrySec = unauthProbeLimiter.take(ip);
      if (retrySec > 0) {
        c.header("Retry-After", String(retrySec));
        account.audit("rate_limited", ip, `unauth ${c.req.method} ${c.req.path}`);
        throw new HTTPException(429, { message: "Too many requests; try again later" });
      }
      throw new HTTPException(401, { message: "Login required" });
    }
    c.set("sessionToken", token!);
    c.set("actorId", account.identity().id);
    await next();
  });

  api.get("/me", c => c.json({ username: account.identity().username }));
  api.post("/logout", c => {
    account.logout(c.get("sessionToken"), clientIp(c, trustProxy));
    setSessionCookie(c, "", 0);
    // Attachments stay in this browser's cache while signed in (they are fetched once, kept per session cookie); signing
    // out also empties it where the browser honours this (HTTPS or this machine).
    c.header("Clear-Site-Data", '"cache"');
    return c.json({ ok: true });
  });

  // Security, credentials, 2FA & session management routes (A112/A115)
  api.get("/security", c => c.json(account.securityStatus(c.get("sessionToken"))));
  api.post("/security/totp/setup", c => {
    const meta = checkSecurityMutationRate(c);
    return c.json(account.beginTotpSetup(meta.ip));
  });
  api.post("/security/totp/enable", jsonBody, async c => {
    const meta = checkSecurityMutationRate(c);
    const input = await readJson(c);
    return c.json(await account.enableTotp(input.password, input.code, c.get("sessionToken"), meta.ip));
  });
  api.post("/security/totp/disable", jsonBody, async c => {
    const meta = checkSecurityMutationRate(c);
    const input = await readJson(c);
    await account.disableTotp(input.password, input.code, c.get("sessionToken"), meta.ip);
    return c.json({ ok: true });
  });
  api.post("/security/totp/recovery-codes", jsonBody, async c => {
    const meta = checkSecurityMutationRate(c);
    const input = await readJson(c);
    return c.json(await account.regenerateRecoveryCodes(input.password, input.code, meta.ip));
  });
  api.post("/security/password", jsonBody, async c => {
    const meta = checkSecurityMutationRate(c);
    const input = await readJson(c);
    const res = await account.changePassword(input.currentPassword, input.newPassword, input.totp, c.get("sessionToken"), meta);
    setSessionCookie(c, res.token, 7 * 24 * 60 * 60);
    return c.json({ ok: true, revokedOtherSessions: res.revokedOtherSessions });
  });
  api.post("/security/username", jsonBody, async c => {
    const meta = checkSecurityMutationRate(c);
    const input = await readJson(c);
    const res = await account.changeUsername(input.currentPassword, input.newUsername, input.totp, c.get("sessionToken"), meta);
    setSessionCookie(c, res.token, 7 * 24 * 60 * 60);
    return c.json({ username: res.username, revokedOtherSessions: res.revokedOtherSessions });
  });
  api.delete("/security/sessions/:id", c => {
    const meta = checkSecurityMutationRate(c);
    return c.json(account.revokeSession(c.req.param("id"), c.get("sessionToken"), meta.ip));
  });
  api.post("/security/sessions/revoke-others", c => {
    const meta = checkSecurityMutationRate(c);
    return c.json(account.revokeOtherSessions(c.get("sessionToken"), meta.ip));
  });
}
