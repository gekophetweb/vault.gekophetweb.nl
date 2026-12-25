import { describe, expect, it } from "vitest";
import { createSignKeys, generateKey, generateKeyPair, signEncryptionKey } from "@vault/core";
import { bearer, loginBody, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security review 2026-12-25, ninth round, finding 1: a signing key stored with only a stolen session could never be replaced.
const { db } = withTestDb();
const OWNER = "owner@example.com";

async function planted() {
  const s = setup(db);
  const u = await newUser(s, OWNER);
  const login = async () => (await (await s.post("/api/auth/login", loginBody(u.authKey, OWNER))).json()) as { accessToken: string; keys: Record<string, string> };
  const thief = bearer((await login()).accessToken);
  const theirs = await createSignKeys(generateKey());
  const bad = { ...theirs.upload, keySig: signEncryptionKey(theirs.keys, u.userId, generateKeyPair().publicKey) };
  expect((await call(s, "PUT", "/api/account/sign-key", thief, bad)).status).toBe(204);
  const mine = await createSignKeys(generateKey());
  const own = { ...mine.upload, keySig: signEncryptionKey(mine.keys, u.userId, u.keys.publicKey) };
  const replace = (auth: Record<string, string>, body: object) => call(s, "POST", "/api/account/sign-key", auth, { ...own, replaces: bad.signPublicKey, currentAuthKey: u.authKey, ...body });
  return { s, u, login, thief, bad, own, replace };
}

describe("a signing key planted with a stolen session", () => {
  it("is replaced with the master password, which signs the other sessions out and tells the owner", async () => {
    const { s, u, login, thief, own, replace } = await planted();
    expect((await replace(u.auth, {})).status).toBe(204);
    expect((await call(s, "GET", "/api/account", thief)).status).toBe(401);
    expect((await login()).keys).toMatchObject(own);
    expect(s.mailer.sent.map((m) => m.subject)).toContain("Your signing key was replaced");
  });

  it("isn't replaced without the password, nor when another key took its place meanwhile", async () => {
    const { u, login, bad, own, replace } = await planted();
    expect((await replace(u.auth, { currentAuthKey: "x".repeat(43) })).status).toBe(401);
    expect((await replace(u.auth, { replaces: own.signPublicKey })).status).toBe(409);
    expect((await login()).keys).toMatchObject(bad);
  });

  it("takes the 2FA code when that is on", async () => {
    const { u, replace } = await planted();
    await db.sql`update users set totp_login_secret_enc = 'v1.x' where id = ${u.userId}`;
    const r = await replace(u.auth, {});
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ code: "totp_required" });
  });
});
