import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { TEAM_SIGNATURE_HEADER } from "@vault/api-client";
import { createSignKeys, generateKey, signEncryptionKey, signTeamChange } from "@vault/core";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, join, makeTeam } from "./helpers/team.js";

// Security review 2026-12-25, ninth round, finding 11: with only the session of an admin whose app signs its team changes,
// everybody could still lose access: stopping it, giving it back, removing someone and leaving weren't signed.
const { db } = withTestDb();
const junk = () => `v1.${randomBytes(12).toString("base64url")}.${randomBytes(48).toString("base64url")}`;

it("stopping access, giving it back, removing someone and leaving need the signature of an account that signs", async () => {
  const open = { limit: 1000, windowMs: 3_600_000 };
  const s = setup(db, { rateLimits: { register: open, login: open } });
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const T = `/api/teams/${team.id}`;
  const admin2 = await fullMember(s, admin, team, "admin2@example.com");
  const m1 = await fullMember(s, admin, team, "m1@example.com");
  const waiting = await newUser(s, "waiting@example.com");
  await join(s, admin, team.id, waiting, "waiting@example.com");
  const { keys, upload } = await createSignKeys(generateKey());
  expect((await call(s, "PUT", "/api/account/sign-key", admin.auth, { ...upload, keySig: signEncryptionKey(keys, admin.userId, admin.keys.publicKey) })).status).toBe(204);
  // Without a body, as the apps send these.
  const signed = async (method: string, path: string, body?: unknown) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const signature = await signTeamChange(keys, { userId: admin.userId, method, path, accessToken: admin.auth.authorization!.slice(7), body: text });
    return (await call(s, method, path, { ...admin.auth, [TEAM_SIGNATURE_HEADER]: signature }, body)).status;
  };
  const plain = async (method: string, path: string) => (await call(s, method, path, admin.auth)).status;
  const at = (id: string) => `${T}/members/${id}`;

  // An older app, which doesn't sign: as it always was.
  expect(await plain("POST", `${at(m1.userId)}/suspend`)).toBe(204);
  expect(await plain("DELETE", `${at(m1.userId)}/suspend`)).toBe(204);
  expect(await signed("PATCH", at(admin2.userId), { role: "admin", rosterSeq: 1, keyVersion: 1, rosterEnc: junk() })).toBe(204);

  expect(await plain("POST", `${at(m1.userId)}/suspend`)).toBe(426);
  expect(await plain("DELETE", `${at(m1.userId)}/suspend`)).toBe(426);
  expect(await plain("DELETE", at(waiting.userId))).toBe(426);
  expect(await plain("DELETE", at(admin.userId))).toBe(426);
  const left = await db.sql`select suspended_at from team_members where team_id = ${team.id}`;
  expect(left.map((r) => r.suspended_at)).toEqual([null, null, null, null]);

  expect(await signed("POST", `${at(m1.userId)}/suspend`)).toBe(204);
  expect(await signed("DELETE", `${at(m1.userId)}/suspend`)).toBe(204);
  expect(await signed("DELETE", at(waiting.userId))).toBe(204);
  expect(await signed("DELETE", at(admin.userId))).toBe(204);
});
