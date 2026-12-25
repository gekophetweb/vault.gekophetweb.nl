import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { TEAM_SIGNATURE_HEADER } from "@vault/api-client";
import { createRecoveryMaterial, createSignKeys, createUserKeys, encryptTeamItem, generateKey, newItemPayload, rewrapForNewPassword, sealTeamKey, signEncryptionKey, signTeamChange, type SignKeys } from "@vault/core";
import { FAST, PASSWORD, newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam, type U } from "./helpers/team.js";

// Security review 2026-12-25, ninth round, finding 10: what still raised a team's revision while an admin held its writes, so that
// their key change couldn't land.
const { db } = withTestDb();
const b64 = (n: number) => randomBytes(n).toString("base64url");
const junk = (n = 48) => `v1.${b64(12)}.${b64(n)}`;
const sealed = () => `s1.${b64(32)}.${b64(12)}.${b64(48)}`;

async function giveSignKey(s: Setup, u: U): Promise<SignKeys> {
  const { keys, upload } = await createSignKeys(generateKey());
  expect((await call(s, "PUT", "/api/account/sign-key", u.auth, { ...upload, keySig: signEncryptionKey(keys, u.userId, u.keys.publicKey) })).status).toBe(204);
  return keys;
}
async function signed(s: Setup, u: U, keys: SignKeys, method: string, path: string, body: unknown = {}) {
  const accessToken = u.auth.authorization!.slice(7);
  const signature = await signTeamChange(keys, { userId: u.userId, method, path, accessToken, body: JSON.stringify(body) });
  return call(s, method, path, { ...u.auth, [TEAM_SIGNATURE_HEADER]: signature }, body);
}

async function world() {
  const s = setup(db);
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const member = await fullMember(s, admin, team, "member@example.com");
  const keys = await giveSignKey(s, admin);
  const T = `/api/teams/${team.id}`;
  expect((await signed(s, admin, keys, "POST", "/api/account/signs-team-changes")).status).toBe(204);
  /** The admin's key change, built from the team as it is now. */
  const build = async () => {
    const [t] = await db.sql`select revision from teams where id = ${team.id}`;
    return {
      baseRevision: Number(t!.revision), keyVersion: 2, nameEnc: junk(), notesEnc: junk(), rosterEnc: junk(), keyLink: junk(),
      members: [admin, member].map((u) => ({ userId: u.userId, wrappedTeamKey: sealed() })), items: [], folders: [],
    };
  };
  const hold = () => signed(s, admin, keys, "POST", `${T}/hold-writes`);
  const rotate = async (body: unknown) => (await signed(s, admin, keys, "POST", `${T}/rotate`, body)).status;
  const save = async () => {
    const id = uuid();
    const e = await encryptTeamItem(team.key, team.ref, id, newItemPayload({ name: "x" }));
    return (await call(s, "PUT", `/api/items/${id}`, member.auth, { folderId: null, ...e, baseRevision: null, teamId: team.id, keyVersion: 1 })).status;
  };
  return { s, admin, member, team, T, keys, build, hold, rotate, save };
}

describe("a key change under a hold", () => {
  it("lands after a request that changes nothing", async () => {
    const w = await world();
    expect((await w.hold()).status).toBe(200);
    expect(await w.save()).toBe(429);
    // "Give access back" to a member who has access: nothing to do, but the team's revision goes up.
    const body = await w.build();
    const path = `${w.T}/members/${w.member.userId}/suspend`;
    const signature = await signTeamChange(w.keys, { userId: w.admin.userId, method: "DELETE", path, accessToken: w.admin.auth.authorization!.slice(7), body: "" });
    expect((await call(w.s, "DELETE", path, { ...w.admin.auth, [TEAM_SIGNATURE_HEADER]: signature })).status).toBe(204);
    // Nothing was logged for it either.
    expect(await db.sql`select event from audit_log where team_id = ${w.team.id} and event in ('team_suspended', 'team_restored')`).toEqual([]);
    expect(await w.rotate(body)).toBe(200);
  });

  it("lands when a member changes their own account key meanwhile, who is asked to wait", async () => {
    const w = await world();
    const { s, member, team } = w;
    const sign = await giveSignKey(s, member);
    expect((await w.hold()).status).toBe(200);
    expect(await w.save()).toBe(429);
    const body = await w.build();

    const started = await call(s, "POST", "/api/account/key-rotation", member.auth, {});
    const { rotationId } = (await started.json()) as { rotationId: string };
    const key = generateKey();
    const { recoveryKey: _r, ...newRecovery } = await createRecoveryMaterial(key);
    const fresh = await createUserKeys(generateKey());
    const [u] = await db.sql`select revision from users where id = ${member.userId}`;
    const commit = await call(s, "POST", `/api/account/key-rotation/${rotationId}/commit`, member.auth, {
      currentAuthKey: member.authKey, accountKeyVersion: 1, revision: Number(u!.revision), ...(await rewrapForNewPassword(key, PASSWORD, FAST)), newRecovery,
      privateKeyEnc: junk(), signPrivateKeyEnc: junk(), spaceList: null,
      publicKey: fresh.upload.publicKey, keySig: signEncryptionKey(sign, member.userId, fresh.keys.publicKey),
      teamKeys: [{ teamId: team.id, keyVersion: 1, wrappedTeamKey: await sealTeamKey(team.key, fresh.keys.publicKey, team.ref, member.userId) }],
    });
    expect(commit.status).toBe(429);
    expect(Number(commit.headers.get("retry-after"))).toBeGreaterThan(0);
    // Nothing of it went in.
    expect(await db.sql`select account_key_version from users where id = ${member.userId}`).toEqual([{ account_key_version: 1 }]);
    expect(await w.rotate(body)).toBe(200);
  });
});
