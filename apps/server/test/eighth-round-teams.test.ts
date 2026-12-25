import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { TEAM_SIGNATURE_HEADER, createApiClient } from "@vault/api-client";
import { createSignKeys, encryptTeamItem, generateKey, newItemPayload, signEncryptionKey, signTeamChange, type SignKeys } from "@vault/core";
import { newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam, type U } from "./helpers/team.js";

// Security review 2026-12-25, eighth round: what someone with only an admin's session could do to a team for good, and
// a member whose saves keep a key change from landing.
const { db } = withTestDb();
const b64 = (n: number) => randomBytes(n).toString("base64url");
/** Well-formed ciphertext nobody can open: the server can't tell it from the real thing. */
const junk = (n = 48) => `v1.${b64(12)}.${b64(n)}`;
const code = async (r: Response) => `${r.status}${r.ok ? "" : ` ${((await r.json()) as { code: string }).code}`}`;

async function giveSignKey(s: Setup, u: U): Promise<SignKeys> {
  const { keys, upload } = await createSignKeys(generateKey());
  const r = await call(s, "PUT", "/api/account/sign-key", u.auth, { ...upload, keySig: signEncryptionKey(keys, u.userId, u.keys.publicKey) });
  expect(r.status).toBe(204);
  return keys;
}

/** What the owner's own app sends: `call`, signed. */
async function signed(s: Setup, u: U, keys: SignKeys, method: string, path: string, body: unknown = {}) {
  const accessToken = u.auth.authorization!.slice("Bearer ".length);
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
  const saveAs = async (u: U, id = uuid()) => {
    const e = await encryptTeamItem(team.key, team.ref, id, newItemPayload({ name: "x" }));
    return call(s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, ...e, baseRevision: null, teamId: team.id, keyVersion: 1 });
  };
  expect((await saveAs(admin)).status).toBe(201);
  const sync = async (u: U) => (await (await call(s, "GET", `${T}/sync`, u.auth)).json()) as { revision: number; items: { id: string }[] };
  const list = (seq: number) => ({ role: "admin", rosterSeq: seq, keyVersion: 1, rosterEnc: junk(400) });
  const rotation = async (seq: number | undefined, more: object = {}) => {
    const now = await sync(admin);
    const people = await db.sql`select user_id from team_members where team_id = ${team.id} and status = 'confirmed' and suspended_at is null`;
    return {
      baseRevision: now.revision,
      keyVersion: 2,
      nameEnc: junk(),
      notesEnc: junk(),
      rosterEnc: junk(400),
      ...(seq === undefined ? {} : { rosterSeq: seq }),
      keyLink: junk(),
      members: people.map((p) => ({ userId: p.user_id as string, wrappedTeamKey: `s1.${b64(32)}.${b64(12)}.${b64(48)}` })),
      items: now.items.map((i) => ({ id: i.id, wrappedItemKey: junk(), payloadEnc: junk() })),
      folders: [],
      ...more,
    };
  };
  const announce = () => signed(s, admin, keys, "POST", "/api/account/signs-team-changes");
  return { s, admin, member, team, keys, T, saveAs, sync, list, rotation, announce };
}

describe("someone with only an admin's session", () => {
  it("can't change the team's key, its member list, name, notes or networks once the owner's app has signed", async () => {
    const w = await world();
    const { s, admin, member, T } = w;
    const flag = async () => ((await (await call(s, "GET", "/api/sync", admin.auth)).json()) as { signsTeamChanges?: boolean }).signsTeamChanges;
    expect(await flag()).toBe(false);
    expect((await w.announce()).status).toBe(204);
    expect(await flag()).toBeUndefined();

    const all: [string, string, unknown][] = [
      ["POST", `${T}/rotate`, await w.rotation(1)],
      ["PATCH", `${T}/members/${admin.userId}`, w.list(1)],
      ["PATCH", `${T}/members/${member.userId}`, { role: "admin" }],
      ["POST", `${T}/members/${member.userId}/reconfirm`, { rosterSeq: 1, keyVersion: 1, rosterEnc: junk() }],
      ["POST", `${T}/members/${member.userId}/confirm`, { wrappedTeamKey: `s1.${b64(32)}.${b64(12)}.${b64(48)}`, keyVersion: 1, rosterEnc: junk(), baseRosterEnc: null }],
      ["PATCH", T, { nameEnc: junk(), keyVersion: 1 }],
      ["PUT", `${T}/notes`, { notesEnc: junk(), keyVersion: 1 }],
      ["PUT", `${T}/ip-allowlist`, { entries: [], previous: [] }],
      // With it, whatever a session moved to the trash would be gone for good.
      ["POST", `${T}/empty-trash`, {}],
    ];
    const before = await db.sql`select * from teams`;
    for (const [m, p, b] of all) {
      expect(await code(await call(s, m, p, admin.auth, b)), `${m} ${p}`).toBe("426 upgrade_required");
      // A key of the thief's own doesn't help.
      const own = (await createSignKeys(generateKey())).keys;
      expect(await code(await signed(s, admin, own, m, p, b)), `${m} ${p}`).toBe("403 signature_invalid");
    }
    expect(await db.sql`select * from teams`).toEqual(before);
    // The owner's app still can.
    expect((await signed(s, admin, w.keys, "PATCH", `${T}/members/${admin.userId}`, w.list(1))).status).toBe(204);
    expect((await signed(s, admin, w.keys, "POST", `${T}/rotate`, await w.rotation(2))).status).toBe(200);
  });

  it("the apps' own api client signs what this server checks", async () => {
    const w = await world();
    const { s, admin, team } = w;
    const api = createApiClient({
      baseUrl: "https://vault.test",
      getTokens: () => ({ accessToken: admin.auth.authorization!.slice("Bearer ".length), refreshToken: "r" }),
      setTokens: () => undefined,
      onLoggedOut: () => undefined,
      fetch: async (url, init) => s.app.request(new URL(String(url)).pathname, init),
    });
    const sign = (r: { method: string; path: string; accessToken: string; body: string }) => signTeamChange(w.keys, { userId: admin.userId, ...r });
    await api.signsTeamChanges(sign);
    await api.setMemberRole(team.id, w.member.userId, { role: "admin" }, sign);
    await api.renameTeam(team.id, { nameEnc: junk(), keyVersion: 1 }, sign);
    await api.setTeamIpAllowlist(team.id, { entries: [], previous: [] }, sign);
    await api.holdTeamWrites(team.id, sign);
    expect((await api.rotateTeam(team.id, { ...(await w.rotation(1)), removeUserIds: [] }, sign)).keyVersion).toBe(2);
    await expect(api.putTeamNotes(team.id, { notesEnc: junk(), keyVersion: 2 })).rejects.toMatchObject({ code: "upgrade_required" });
    await api.putTeamNotes(team.id, { notesEnc: junk(), keyVersion: 2 }, sign);
  });

  it("can't use a signature for another request, or under another session", async () => {
    const w = await world();
    const { s, admin, member, T } = w;
    const path = `${T}/members/${member.userId}`;
    const accessToken = admin.auth.authorization!.slice(7);
    const sig = await signTeamChange(w.keys, { userId: admin.userId, method: "PATCH", path, accessToken, body: JSON.stringify({ role: "member" }) });
    const send = (p: string, body: unknown, auth = admin.auth) => call(s, "PATCH", p, { ...auth, [TEAM_SIGNATURE_HEADER]: sig }, body);
    expect(await code(await send(path, { role: "admin" }))).toBe("403 signature_invalid");
    expect(await code(await send(`${T}/members/${admin.userId}`, { role: "member" }))).toBe("403 signature_invalid");
    expect(await code(await send(path, { role: "member" }, member.auth))).toBe("403 signature_invalid");
    expect((await send(path, { role: "member" })).status).toBe(204);
  });

  it("doesn't get past it by making the account look like one that never signed", async () => {
    const w = await world();
    const { s, admin, T } = w;
    expect(await code(await call(s, "POST", "/api/account/signs-team-changes", admin.auth, {}))).toBe("426 upgrade_required");
    expect((await w.announce()).status).toBe(204);
    const own = await createSignKeys(generateKey());
    const put = await call(s, "PUT", "/api/account/sign-key", admin.auth, { ...own.upload, keySig: signEncryptionKey(own.keys, admin.userId, admin.keys.publicKey) });
    expect(put.status).toBe(409);
    expect(await code(await call(s, "PATCH", T, admin.auth, { nameEnc: junk(), keyVersion: 1 }))).toBe("426 upgrade_required");
  });

  it("an account whose app never signed goes on as before, and its first signed change counts as the announcement", async () => {
    const w = await world();
    const { s, admin, T } = w;
    expect((await call(s, "PATCH", T, admin.auth, { nameEnc: junk(), keyVersion: 1 })).status).toBe(200);
    expect((await signed(s, admin, w.keys, "PATCH", T, { nameEnc: junk(), keyVersion: 1 })).status).toBe(200);
    expect(await code(await call(s, "PATCH", T, admin.auth, { nameEnc: junk(), keyVersion: 1 }))).toBe("426 upgrade_required");
    // Nobody else's account changes with it.
    expect((await call(s, "GET", `${T}/sync`, w.member.auth)).status).toBe(200);
  });
});

describe("a team already stuck behind a list nobody can open", () => {
  it("the admin whose session added it replaces it with a signed key change; nobody else's list goes", async () => {
    const w = await world();
    const { s, admin, member, T } = w;
    const change = (seq: number, more?: object) => w.rotation(seq, more).then((b) => signed(s, admin, w.keys, "POST", `${T}/rotate`, b));
    expect((await call(s, "PATCH", `${T}/members/${admin.userId}`, admin.auth, w.list(1))).status).toBe(204);
    expect((await call(s, "PATCH", `${T}/members/${admin.userId}`, admin.auth, w.list(2))).status).toBe(204);
    const seen = async (u: U) => (await (await call(s, "GET", `${T}/rosters?since=1`, u.auth)).json()) as { rosters: { seq: number; mine?: boolean }[] };
    expect((await seen(admin)).rosters).toMatchObject([{ seq: 2, mine: true }]);
    expect((await seen(member)).rosters[0]).not.toHaveProperty("mine");

    // Only when asked for: a device that is merely behind must not drop a list of the account's other device.
    expect(await code(await change(2))).toBe("409 conflict");
    // Not without a signature.
    expect(await code(await call(s, "POST", `${T}/rotate`, admin.auth, await w.rotation(2, { replaceOwnRosters: true })))).toBe("426 upgrade_required");
    expect((await change(2, { replaceOwnRosters: true })).status).toBe(200);
    expect(await db.sql`select seq, key_version from team_rosters where team_id = ${w.team.id} order by seq`).toMatchObject([{ seq: 1, key_version: 1 }, { seq: 2, key_version: 2 }]);
  });

  it("a list by another admin who stays is never replaced", async () => {
    const w = await world();
    const { s, admin, member, T } = w;
    expect((await call(s, "PATCH", `${T}/members/${member.userId}`, admin.auth, w.list(1))).status).toBe(204);
    expect((await call(s, "PATCH", `${T}/members/${member.userId}`, member.auth, w.list(2))).status).toBe(204);
    expect(await code(await signed(s, admin, w.keys, "POST", `${T}/rotate`, await w.rotation(2, { replaceOwnRosters: true })))).toBe("409 conflict");
  });
});

describe("a member who keeps saving", () => {
  const hold = (w: Awaited<ReturnType<typeof world>>) => signed(w.s, w.admin, w.keys, "POST", `${w.T}/hold-writes`);

  it("can't keep a key change from landing: the admin holds the team's writes for a moment", async () => {
    const w = await world();
    const { s, admin, member, T } = w;
    const r = await hold(w);
    expect(r.status).toBe(200);
    const until = Date.parse(((await r.json()) as { until: string }).until);
    expect(until - w.s.now.t).toBeGreaterThanOrEqual(30_000);
    expect(until - w.s.now.t).toBeLessThanOrEqual(120_000);
    const change = await w.rotation(undefined);
    const save = await w.saveAs(member);
    expect(save.status).toBe(429);
    expect(Number(save.headers.get("retry-after"))).toBeGreaterThan(0);
    // The code every app already keeps a save for.
    expect(await code(save)).toBe("429 rate_limited");
    expect((await w.sync(member)).items).toHaveLength(1);
    const own = uuid();
    const mine = await call(s, "PUT", `/api/items/${own}`, member.auth, { folderId: null, wrappedItemKey: junk(), payloadEnc: junk(), baseRevision: null });
    expect(mine.status).toBe(201);
    const move = await call(s, "POST", `/api/items/${own}/move-to-team`, member.auth, {
      teamId: w.team.id, keyVersion: 1, folderId: null, wrappedItemKey: junk(), payloadEnc: junk(), baseRevision: ((await mine.json()) as { revision: number }).revision,
    });
    expect(await code(move)).toBe("429 rate_limited");
    expect((await signed(s, admin, w.keys, "POST", `${T}/rotate`, change)).status).toBe(200);
    // Landed: the hold is over. (The save is under the old key now, which is the next thing it hears.)
    expect(await code(await w.saveAs(member))).toBe("409 conflict");
  });

  it("the holder can go on saving, and a hold ends by itself", async () => {
    const w = await world();
    const until = Date.parse(((await (await hold(w)).json()) as { until: string }).until);
    expect((await w.saveAs(w.admin)).status).toBe(201);
    // Asked again: the same hold, not a longer one.
    w.s.now.t += 5_000;
    expect(((await (await hold(w)).json()) as { until: string }).until).toBe(new Date(until).toISOString());
    w.s.now.t = until + 1;
    expect((await w.saveAs(w.member)).status).toBe(201);
    // Not again at once: everybody else gets a turn in between.
    expect(await code(await hold(w))).toBe("429 rate_limited");
    w.s.now.t = until + 61_000;
    expect((await hold(w)).status).toBe(200);
  });

  it("only an admin, only signed, and it neither stops a removal nor outlives the holder's access", async () => {
    const w = await world();
    const { s, admin, member, T } = w;
    expect(await code(await call(s, "POST", `${T}/hold-writes`, admin.auth, {}))).toBe("426 upgrade_required");
    const memberKeys = await giveSignKey(s, member);
    expect(await code(await signed(s, member, memberKeys, "POST", `${T}/hold-writes`))).toBe("404 not_found");
    expect((await call(s, "PATCH", `${T}/members/${member.userId}`, admin.auth, { role: "admin" })).status).toBe(204);
    expect((await signed(s, member, memberKeys, "POST", `${T}/hold-writes`)).status).toBe(200);
    expect(await code(await hold(w))).toBe("429 rate_limited");
    expect((await w.saveAs(admin)).status).toBe(429);
    expect(await code(await signed(s, admin, w.keys, "PATCH", T, { nameEnc: junk(), keyVersion: 1 }))).toBe("429 rate_limited");
    expect((await signed(s, admin, w.keys, "POST", `${T}/members/${member.userId}/suspend`)).status).toBe(204);
    expect((await w.saveAs(admin)).status).toBe(201);
  });

  it("is limited per hour", async () => {
    const w = await world();
    const got: number[] = [];
    // The same hold each time, until the hour's share is used up.
    for (let i = 0; i < 13; i++) got.push((await hold(w)).status);
    expect(got).toEqual([...Array<number>(12).fill(200), 429]);
  });
});

describe("emptying a team's trash", () => {
  it("waits while another admin holds the team for a key change", async () => {
    const w = await world();
    expect((await call(w.s, "PATCH", `${w.T}/members/${w.member.userId}`, w.admin.auth, { role: "admin" })).status).toBe(204);
    expect((await signed(w.s, w.admin, w.keys, "POST", `${w.T}/hold-writes`)).status).toBe(200);
    expect(await code(await call(w.s, "POST", `${w.T}/empty-trash`, w.member.auth, {}))).toBe("429 rate_limited");
    expect((await signed(w.s, w.admin, w.keys, "POST", `${w.T}/empty-trash`)).status).toBe(200);
  });
});
