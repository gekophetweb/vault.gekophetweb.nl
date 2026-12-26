import { expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { createSignKeys, encryptTeamItem, generateKey, newItemPayload, signEncryptionKey, signTeamChange } from "@vault/core";
import { bearer, loginBody, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

// Security review 2026-12-26, tenth round, finding 2: a stolen session moved every item of My vault to a team it made, with junk
// in their place, without a password or a signature.
const { db } = withTestDb();
const enc = (t: string) => `v1.AAAAAAAAAAAAAAAA.${t}`;

it("a move to a team takes the account's signature once it signs its team changes", async () => {
  const s = setup(db);
  const u = await newUser(s, "owner@example.com");
  const { keys, upload } = await createSignKeys(generateKey());
  expect((await call(s, "PUT", "/api/account/sign-key", u.auth, { ...upload, keySig: signEncryptionKey(keys, u.userId, u.keys.publicKey) })).status).toBe(204);
  const signed = async (path: string, body: unknown) => {
    const signature = await signTeamChange(keys, { userId: u.userId, method: "POST", path, accessToken: u.auth.authorization!.slice(7), body: JSON.stringify(body) });
    return call(s, "POST", path, { ...u.auth, "x-team-signature": signature }, body);
  };
  const team = await makeTeam(s, u);
  const add = async () => {
    const id = uuid();
    const r = await call(s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, wrappedItemKey: enc("key"), payloadEnc: enc("real"), baseRevision: null });
    return { path: `/api/items/${id}/move-to-team`, id, revision: ((await r.json()) as { revision: number }).revision };
  };
  const body = async (i: { id: string; revision: number }) => {
    const e = await encryptTeamItem(team.key, team.ref, i.id, newItemPayload({ name: "Bank" }));
    return { teamId: team.id, keyVersion: 1, folderId: null, wrappedItemKey: e.wrappedItemKey, payloadEnc: e.payloadEnc, baseRevision: i.revision };
  };
  // An app from before this, on an account that doesn't sign yet.
  const first = await add();
  expect((await call(s, "POST", first.path, u.auth, await body(first))).status).toBe(200);

  expect((await signed("/api/account/signs-team-changes", {})).status).toBe(204);
  const item = await add();
  const b = await body(item);
  const thief = bearer(((await (await s.post("/api/auth/login", loginBody(u.authKey, "owner@example.com"))).json()) as { accessToken: string }).accessToken);
  expect((await call(s, "POST", item.path, thief, b)).status).toBe(426);
  expect((await call(s, "POST", item.path, { ...thief, "x-team-signature": "AAAA" }, b)).status).toBe(403);
  expect((await db.sql`select payload_enc from items where id = ${item.id}`)[0]!.payload_enc).toBe(enc("real"));
  expect((await signed(item.path, b)).status).toBe(200);
});
