import { describe, expect, it } from "vitest";
import { createAccount, createSignKeys, deriveRecoveryAuth, signEncryptionKey } from "@vault/core";
import { FAST, PASSWORD, bearer, loginBody, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, join, makeTeam } from "./helpers/team.js";

const { db } = withTestDb();

/** A registered, logged-in user with their account key at hand so they can create signing keys. */
async function user(s: Setup, email: string) {
  const reg = await registerAndVerify(s, email);
  const res = await s.post("/api/auth/login", loginBody(reg.authKey, email));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { accessToken: string; userId: string };
  return { auth: bearer(body.accessToken), userId: body.userId, keys: reg.keys, authKey: reg.authKey, email, accountKey: reg.acct.secrets.accountKey };
}
type U = Awaited<ReturnType<typeof user>>;

async function signBody(u: U) {
  const { keys, upload } = await createSignKeys(u.accountKey);
  return { ...upload, keySig: signEncryptionKey(keys, u.userId, u.keys.publicKey) };
}
const putSign = (s: Setup, u: U, body: unknown) => call(s, "PUT", "/api/account/sign-key", u.auth, body);
const login = async (s: Setup, u: U) =>
  (await (await s.post("/api/auth/login", loginBody(u.authKey, u.email))).json()) as { keys: Record<string, string> | null };

describe("signing keys", () => {
  it("uploads once; a second upload is 409 conflict and changes nothing", async () => {
    const s = setup(db);
    const u = await user(s, "sign@example.com");
    const first = await signBody(u);
    expect((await putSign(s, u, first)).status).toBe(204);
    const again = await putSign(s, u, await signBody(u));
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe("conflict");
    expect((await login(s, u)).keys).toMatchObject(first);
  });

  it("is 409 no_keys without an X25519 keypair", async () => {
    const s = setup(db);
    const acct = await createAccount(PASSWORD, FAST);
    const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
    // No keypair in the body: JSON.stringify drops the undefined `keys`.
    const rest = { ...acct.registration, keys: undefined };
    expect((await s.post("/api/auth/register", { email: "nokeys@example.com", ...rest, recoveryAuth })).status).toBe(201);
    const m = /verify\?token=([A-Za-z0-9_-]+)/.exec(s.mailer.sent.at(-1)!.text);
    expect((await s.post("/api/auth/verify-email", { token: m![1]!, authKey: rest.authKey })).status).toBe(204);
    const l = (await (await s.post("/api/auth/login", loginBody(rest.authKey, "nokeys@example.com"))).json()) as { accessToken: string; userId: string };
    const u = { auth: bearer(l.accessToken), userId: l.userId, keys: acct.secrets.userKeys, accountKey: acct.secrets.accountKey } as U;
    const res = await putSign(s, u, await signBody(u));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("no_keys");
  });

  it("needs auth and a valid body", async () => {
    const s = setup(db);
    const u = await user(s, "val@example.com");
    expect((await call(s, "PUT", "/api/account/sign-key", {}, await signBody(u))).status).toBe(401);
    expect((await putSign(s, u, { signPublicKey: "x" })).status).toBe(400);
  });

  it("login omits the fields until set", async () => {
    const s = setup(db);
    const u = await user(s, "omit@example.com");
    const before = (await login(s, u)).keys!;
    expect(before).not.toHaveProperty("signPublicKey");
    expect(before).not.toHaveProperty("signPrivateKeyEnc");
    expect(before).not.toHaveProperty("keySig");
    const body = await signBody(u);
    await putSign(s, u, body);
    expect((await login(s, u)).keys).toMatchObject(body);
  });

  it("admin members view and public-key include signPublicKey and keySig; plain members never see them", async () => {
    const s = setup(db);
    const admin = await user(s, "admin@example.com");
    const bob = await user(s, "bob@example.com");
    const t = await makeTeam(s, admin);
    const adminBody = await signBody(admin);
    const bobBody = await signBody(bob);
    expect((await putSign(s, admin, adminBody)).status).toBe(204);
    await join(s, admin, t.id, bob, "bob@example.com");

    // Accepted member without signing keys yet: fields are absent.
    const bare = (await (await call(s, "GET", `/api/teams/${t.id}/members/${bob.userId}/public-key`, admin.auth)).json()) as Record<string, string>;
    expect(bare).not.toHaveProperty("signPublicKey");
    expect(bare).not.toHaveProperty("keySig");

    expect((await putSign(s, bob, bobBody)).status).toBe(204);
    const pk = (await (await call(s, "GET", `/api/teams/${t.id}/members/${bob.userId}/public-key`, admin.auth)).json()) as Record<string, string>;
    expect(pk.signPublicKey).toBe(bobBody.signPublicKey);
    expect(pk.keySig).toBe(bobBody.keySig);

    const view = (await (await call(s, "GET", `/api/teams/${t.id}/members`, admin.auth)).json()) as { members: Record<string, string>[] };
    const me = view.members.find((m) => m.userId === admin.userId)!;
    expect(me.signPublicKey).toBe(adminBody.signPublicKey);
    expect(me.keySig).toBe(adminBody.keySig);
    // Accepted (unconfirmed) members show no key material in the list.
    const bobRow = view.members.find((m) => m.userId === bob.userId)!;
    expect(bobRow.publicKey).toBeNull();
    expect(bobRow).not.toHaveProperty("signPublicKey");

    // Confirmed plain member sees email and role only.
    const { confirmBody } = await import("./helpers/team.js");
    const conf = await call(s, "POST", `/api/teams/${t.id}/members/${bob.userId}/confirm`, admin.auth, await confirmBody(s, admin, t, bob.userId, bob.keys.publicKey));
    expect(conf.status).toBe(204);
    const plain = (await (await call(s, "GET", `/api/teams/${t.id}/members`, bob.auth)).json()) as { members: Record<string, string>[] };
    for (const m of plain.members) expect(Object.keys(m).sort()).toEqual(["email", "role"]);
    const adminView = (await (await call(s, "GET", `/api/teams/${t.id}/members`, admin.auth)).json()) as { members: Record<string, string>[] };
    const bobConfirmed = adminView.members.find((m) => m.userId === bob.userId)!;
    expect(bobConfirmed.signPublicKey).toBe(bobBody.signPublicKey);
    expect(bobConfirmed.keySig).toBe(bobBody.keySig);
  });
});
