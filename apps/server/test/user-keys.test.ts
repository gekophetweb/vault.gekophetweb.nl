import { describe, expect, it } from "vitest";
import { createAccount, createUserKeys, deriveRecoveryAuth } from "@vault/core";
import { FAST, PASSWORD, bearer, loginBody, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();
const EMAIL = "keys@example.com";

const put = (s: Setup, body: unknown, h: Record<string, string>) =>
  s.app.request("/api/account/keys", {
    method: "PUT",
    headers: { "content-type": "application/json", ...h },
    body: JSON.stringify(body),
  });

/** Registers with or without the `keys` field, verifies, logs in. */
async function registerWith(s: Setup, withKeys: boolean) {
  const acct = await createAccount(PASSWORD, FAST);
  const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
  const { keys, ...rest } = acct.registration;
  const reg = await s.post("/api/auth/register", { email: EMAIL, ...(withKeys ? { ...rest, keys } : rest), recoveryAuth });
  expect(reg.status).toBe(201);
  const m = /verify\?token=([A-Za-z0-9_-]+)/.exec(s.mailer.sent.at(-1)!.text);
  expect((await s.post("/api/auth/verify-email", { token: m![1]!, authKey: rest.authKey })).status).toBe(204);
  const res = await s.post("/api/auth/login", loginBody(rest.authKey, EMAIL));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { accessToken: string; keys: unknown };
  return { acct, keys, body, auth: bearer(body.accessToken) };
}

describe("user keypairs", () => {
  it("register with keys: login returns the same keys", async () => {
    const s = setup(db);
    const r = await registerWith(s, true);
    expect(r.body.keys).toEqual(r.keys);
  });

  it("register without keys: login gives null, PUT stores once, second PUT is 409", async () => {
    const s = setup(db);
    const r = await registerWith(s, false);
    expect(r.body.keys).toBeNull();
    const { upload } = await createUserKeys(new Uint8Array(32).fill(7));
    expect((await put(s, upload, r.auth)).status).toBe(204);
    const other = (await createUserKeys(new Uint8Array(32).fill(9))).upload;
    const again = await put(s, other, r.auth);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe("conflict");
    const login = await s.post("/api/auth/login", loginBody(r.acct.registration.authKey, EMAIL));
    expect(((await login.json()) as { keys: unknown }).keys).toEqual(upload);
  });

  describe("re-registering an unverified account", () => {
    const keysRow = async (email: string) =>
      db.sql`select k.public_key, k.private_key_enc from user_keys k join users u on u.id = k.user_id where lower(u.email) = ${email}`;
    const reg = async (s: Setup, withKeys: boolean) => {
      const acct = await createAccount(PASSWORD, FAST);
      const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
      const { keys, ...rest } = acct.registration;
      const res = await s.post("/api/auth/register", { email: EMAIL, ...(withKeys ? { ...rest, keys } : rest), recoveryAuth });
      expect(res.status).toBe(201);
      return { keys, authKey: rest.authKey, link: /verify\?token=([A-Za-z0-9_-]+)/.exec(s.mailer.sent.at(-1)!.text)?.[1] ?? "" };
    };
    const verify = async (s: Setup, r: { authKey: string; link: string }) =>
      expect((await s.post("/api/auth/verify-email", { token: r.link, authKey: r.authKey })).status).toBe(204);

    it("a later sign-up's keypair replaces the old one only once its own link is confirmed", async () => {
      const s = setup(db);
      const first = await reg(s, true);
      const second = await reg(s, true);
      expect(await keysRow(EMAIL)).toMatchObject([{ public_key: first.keys.publicKey }]);
      await verify(s, second);
      const rows = await keysRow(EMAIL);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ public_key: second.keys.publicKey, private_key_enc: second.keys.privateKeyEnc });
    });

    it("removes the old keypair when the confirmed later sign-up has none", async () => {
      const s = setup(db);
      await reg(s, true);
      await verify(s, await reg(s, false));
      expect(await keysRow(EMAIL)).toHaveLength(0);
    });

    it("leaves a verified account's keys untouched", async () => {
      const s = setup(db);
      const first = await registerWith(s, true);
      await reg(s, true);
      expect(await keysRow(EMAIL)).toMatchObject([
        { public_key: first.keys.publicKey, private_key_enc: first.keys.privateKeyEnc },
      ]);
    });
  });

  it("PUT requires authentication", async () => {
    const s = setup(db);
    const { upload } = await createUserKeys(new Uint8Array(32).fill(7));
    expect((await put(s, upload, {})).status).toBe(401);
  });

  it("rejects a publicKey that is not 32 bytes of b64url", async () => {
    const s = setup(db);
    const r = await registerWith(s, false);
    const { upload } = await createUserKeys(new Uint8Array(32).fill(7));
    for (const publicKey of ["AAAA", `${upload.publicKey}AA`, "!".repeat(43)]) {
      const res = await put(s, { ...upload, publicKey }, r.auth);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("validation");
    }
  });

  it("rejects a malformed publicKey at register", async () => {
    const s = setup(db);
    const acct = await createAccount(PASSWORD, FAST);
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    const res = await s.post("/api/auth/register", {
      email: EMAIL,
      ...acct.registration,
      keys: { ...acct.registration.keys, publicKey: "AAAA" },
      recoveryAuth,
    });
    expect(res.status).toBe(400);
  });

  it("deleting the account removes the user_keys row", async () => {
    const s = setup(db);
    const reg = await registerAndVerify(s, EMAIL);
    const login = await s.post("/api/auth/login", loginBody(reg.authKey, EMAIL));
    const { accessToken, userId } = (await login.json()) as { accessToken: string; userId: string };
    const count = async () => (await db.sql`select count(*)::int as n from user_keys where user_id = ${userId}`)[0]!.n;
    expect(await count()).toBe(1);
    const del = await s.app.request("/api/account", {
      method: "DELETE",
      headers: { "content-type": "application/json", ...bearer(accessToken) },
      body: JSON.stringify({ authKey: reg.authKey }),
    });
    expect(del.status).toBe(204);
    expect(await count()).toBe(0);
  });
});
