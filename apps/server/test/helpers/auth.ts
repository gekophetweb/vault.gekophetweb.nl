import { expect } from "vitest";
import { createAccount, deriveRecoveryAuth, type KdfParams } from "@vault/core";
import { createApp, type AppDeps } from "../../src/app.js";
import { MemoryMailer } from "../../src/mail/mailer.js";
import type { Db } from "../../src/db/client.js";
import { testConfig } from "./config.js";

export const FAST: KdfParams = { alg: "argon2id", memoryKiB: 1024, iterations: 1, parallelism: 1 };
export const PASSWORD = "correct horse battery staple";
export const EMAIL = "Alice@Example.com";
export const START = Date.parse("2026-01-01T00:00:00Z");

/** A fresh app (and so fresh rate limiters) with a controllable clock. */
export function setup(db: Db, opts: { rateLimits?: AppDeps["rateLimits"]; now?: number; trustedProxies?: string[]; syncGate?: AppDeps["syncGate"] } = {}) {
  const now = { t: opts.now ?? START };
  const mailer = new MemoryMailer();
  const config = testConfig({
    kdfMin: { memoryKiB: 1024, iterations: 1 },
    ...(opts.trustedProxies ? { trustedProxies: opts.trustedProxies } : {}),
  });
  const app = createApp({ config, db, mailer, clock: () => new Date(now.t), rateLimits: opts.rateLimits, syncGate: opts.syncGate });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { app, mailer, post, now, config };
}
export type Setup = ReturnType<typeof setup>;

export const loginBody = (authKey: string, email = EMAIL, totpCode?: string) => ({
  email,
  authKey,
  deviceName: "test browser",
  deviceType: "web",
  ...(totpCode === undefined ? {} : { totpCode }),
});

export const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

export async function registerAndVerify(s: Setup, email = EMAIL, password = PASSWORD) {
  const acct = await createAccount(password, FAST);
  const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
  const reg = await s.post("/api/auth/register", { email, ...acct.registration, recoveryAuth });
  expect(reg.status).toBe(201);
  const m = /verify\?token=([A-Za-z0-9_-]+)/.exec(s.mailer.sent.at(-1)!.text);
  expect((await s.post("/api/auth/verify-email", { token: m![1]!, authKey: acct.registration.authKey })).status).toBe(204);
  return { acct, authKey: acct.registration.authKey, keys: acct.secrets.userKeys };
}

export async function loginOk(s: Setup, authKey: string, totpCode?: string) {
  const res = await s.post("/api/auth/login", loginBody(authKey, EMAIL, totpCode));
  expect(res.status).toBe(200);
  return (await res.json()) as { accessToken: string; refreshToken: string; userId: string };
}

/** The bearer header after a refresh, which a change of credentials makes the device do (its access token ends). */
export async function refreshed(s: Setup, refreshToken: string) {
  const res = await s.post("/api/auth/refresh", { refreshToken });
  expect(res.status).toBe(200);
  return bearer(((await res.json()) as { accessToken: string }).accessToken);
}

/** Registers, verifies and logs in a user; returns their bearer header. */
export async function newUser(s: Setup, email: string) {
  const reg = await registerAndVerify(s, email);
  const res = await s.post("/api/auth/login", loginBody(reg.authKey, email));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { accessToken: string; refreshToken: string; userId: string };
  return { auth: bearer(body.accessToken), refreshToken: body.refreshToken, userId: body.userId, keys: reg.keys, authKey: reg.authKey };
}
