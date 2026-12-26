import { expect, it } from "vitest";
import { createAccount, createRecoveryMaterial, deriveRecoveryAuth, createSignKeys, generateKey, rewrapForNewPassword, signEncryptionKey, toB64url } from "@vault/core";
import { FAST, PASSWORD, bearer, loginBody, loginOk, registerAndVerify, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

// Security review 2026-12-26, tenth round, finding 7: the server took an encryption key nobody can seal to (see
// packages/vault-client/test/tenth-round-low-order-key.test.ts for what it did to a team).
const { db } = withTestDb();
const enc = (tag: string) => `v1.AAAAAAAAAAAAAAAA.${tag}`;

it("an account-key change to an all-zero encryption key, signed by the account's new signing key, is refused", async () => {
  const s = setup(db);
  const reg = await registerAndVerify(s);
  const { accessToken, userId } = await loginOk(s, reg.authKey);
  const auth = bearer(accessToken);
  const old = await createSignKeys(reg.acct.secrets.accountKey);
  expect((await call(s, "PUT", "/api/account/sign-key", auth, { ...old.upload, keySig: signEncryptionKey(old.keys, userId, reg.keys.publicKey) })).status).toBe(204);
  const team = await makeTeam(s, { auth, userId, keys: reg.keys, authKey: reg.authKey } as Parameters<typeof makeTeam>[1]);

  const { rotationId } = (await (await call(s, "POST", "/api/account/key-rotation", auth, {})).json()) as { rotationId: string };
  const key = generateKey();
  const { recoveryKey: _, ...newRecovery } = await createRecoveryMaterial(key);
  const fresh = await createSignKeys(key);
  const zeros = new Uint8Array(32);
  const [u] = await db.sql`select revision from users where id = ${userId}`;
  const res = await call(s, "POST", `/api/account/key-rotation/${rotationId}/commit`, auth, {
    currentAuthKey: reg.authKey, accountKeyVersion: 1, revision: Number(u!.revision), ...(await rewrapForNewPassword(key, PASSWORD, FAST)), newRecovery,
    privateKeyEnc: enc("newprivate"), spaceList: null, ...fresh.upload, publicKey: toB64url(zeros), keySig: signEncryptionKey(fresh.keys, userId, zeros),
    teamKeys: [{ teamId: team.id, keyVersion: 1, wrappedTeamKey: `s1.${"A".repeat(43)}.${"A".repeat(16)}.${"A".repeat(64)}` }],
  });
  expect(res.status).toBe(400);
  const [k] = await db.sql`select public_key from user_keys where user_id = ${userId}`;
  expect(k!.public_key).toBe(toB64url(reg.keys.publicKey));
}, 30_000);

it("nor at sign-up, or as the first keypair of an account without one", async () => {
  const s = setup(db);
  const acct = await createAccount(PASSWORD, FAST);
  const { keys, ...old } = acct.registration as typeof acct.registration & { keys?: { publicKey: string; privateKeyEnc: string } };
  const body = { email: "new@example.com", ...old, recoveryAuth: await deriveRecoveryAuth(acct.secrets.recoveryKey) };
  const bad = { ...keys!, publicKey: toB64url(new Uint8Array(32)) };
  expect((await s.post("/api/auth/register", { ...body, keys: bad })).status).toBe(400);
  expect((await s.post("/api/auth/register", body)).status).toBe(201);
  const token = /verify\?token=([A-Za-z0-9_-]+)/.exec(s.mailer.sent.at(-1)!.text)![1]!;
  expect((await s.post("/api/auth/verify-email", { token, authKey: old.authKey })).status).toBe(204);
  const auth = bearer(((await (await s.post("/api/auth/login", loginBody(old.authKey, "new@example.com"))).json()) as { accessToken: string }).accessToken);
  expect((await call(s, "PUT", "/api/account/keys", auth, bad)).status).toBe(400);
  expect((await call(s, "PUT", "/api/account/keys", auth, keys!)).status).toBe(204);
}, 30_000);
