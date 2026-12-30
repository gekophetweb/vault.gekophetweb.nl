import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { LONGEST_OF_DAY, MORE_OF_DAY } from "../src/account/space-lists.js";
import { ACCOUNT_LIMIT_FACTOR } from "../src/security/rate-limit.js";
import { syncGate } from "../src/security/sync-gate.js";
import { bearer, loginBody, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam, type U } from "./helpers/team.js";

// Security audit 2026-12-27, twelfth round, findings 16, 17 and 18: what one session could still push out of the history of vault lists,
// write and fetch, once its limits were used up.
const { db } = withTestDb();
const MIB = 1024 * 1024;
const b64 = (n: number) => randomBytes(n).toString("base64url");
const junk = (chars = 64) => `v1.${b64(12)}.${"A".repeat(chars)}`;
const sealed = () => `s1.${b64(32)}.${b64(12)}.${b64(48)}`;
const sidOf = (auth: Record<string, string>) => (JSON.parse(Buffer.from(auth.authorization!.split(".")[1]!, "base64url").toString()) as { sid: string }).sid;

async function world() {
  const now = { t: 0 };
  const gate = syncGate(() => new Date(now.t));
  const big = { limit: 10_000, windowMs: 3_600_000 };
  const s = setup(db, { syncGate: gate, rateLimits: { login: big, register: big } });
  now.t = s.now.t;
  const u = await newUser(s, "owner@example.com");
  /** Another session of the same account. */
  const login = async () => bearer(((await (await s.post("/api/auth/login", loginBody(u.authKey, "owner@example.com"))).json()) as { accessToken: string }).accessToken);
  const putList = (auth: Record<string, string>, enc: string, baseRevision: number) => call(s, "PUT", "/api/account/space-list", auth, { enc, baseRevision, accountKeyVersion: 1 });
  const later = (ms: number) => void ((s.now.t += ms), (now.t += ms));
  return { s, u, gate, login, putList, later, sid: sidOf(u.auth) };
}
/** Uses up what `take` gives, down to the last byte. */
const drain = (take: (bytes: number) => boolean) => {
  for (let part = 256 * MIB; part >= 1; part = Math.floor(part / 2)) while (take(part));
};

describe("the newest vault list of a busy day (finding 16)", () => {
  it.each([3, 5, 9])("stays in the history after %i other changes and one junk write", async (others) => {
    const { s, u, login, putList, later } = await world();
    const thief = await login();
    const list = (text: string) => `v1.AAAAAAAAAAAAAAAA.${text}${"A".repeat(40)}`;
    let revision = 0;
    const put = async (auth: Record<string, string>, text: string) => {
      const r = await putList(auth, list(text), revision);
      expect(r.status).toBe(200);
      revision = ((await r.json()) as { revision: number }).revision;
    };
    for (let i = 0; i < others; i++) {
      await put(u.auth, `change${i}`);
      later(60_000);
    }
    await put(u.auth, "with-the-new-vault");
    later(2000);
    // However many the stolen session writes after it.
    for (let i = 0; i < MORE_OF_DAY + 10; i++) await put(thief, `junk${i}`);
    const kept = ((await (await call(s, "GET", "/api/account/space-lists", u.auth)).json()) as { lists: { enc: string }[] }).lists.map((l) => l.enc);
    expect(kept).toContain(list("with-the-new-vault"));
    // And it isn't kept by keeping everything.
    expect(kept.filter((l) => l.includes("junk")).length).toBeLessThanOrEqual(MORE_OF_DAY + LONGEST_OF_DAY + 1);
  });
});

describe("what the hourly write limits missed (finding 17)", () => {
  it("vault lists have a limit of their own, for each session", async () => {
    const { u, login, putList, later } = await world();
    const other = await login();
    const big = junk(200_000);
    let revision = 0;
    let refused: Response | undefined;
    for (let n = 0; n < 400 && !refused; n++) {
      const r = await putList(u.auth, big, revision);
      if (r.status === 200) revision++;
      else refused = r;
    }
    expect(refused?.status).toBe(429);
    expect(Number(refused!.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(revision).toBeGreaterThan(100);
    // The owner's other device goes on, and an hour later this one does too.
    expect((await putList(other, junk(37_000), revision)).status).toBe(200);
    later(3_600_000);
    expect((await putList(await login(), junk(37_000), revision + 1)).status).toBe(200);
  }, 60_000);

  it("junk in a team, or a full share for teams, never stops the list", async () => {
    const { u, gate, putList, sid } = await world();
    for (const team of ["x", "y", "z"]) drain((n) => gate.spendWrite(u.userId, sid, team, n));
    drain((n) => gate.spendWrite(u.userId, sid, "personal", n));
    expect((await putList(u.auth, junk(), 0)).status).toBe(200);
  });

  it("a move to a team, and a team's notes, count like a save in that team", async () => {
    const { s, u, gate, sid } = await world();
    const team = await makeTeam(s, u);
    const ids = [uuid(), uuid()];
    for (const id of ids) expect((await call(s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, wrappedItemKey: junk(), payloadEnc: junk(), baseRevision: null })).status).toBe(201);
    const revOf = async (id: string) => Number((await db.sql`select revision from items where id = ${id}`)[0]!.revision);
    const move = async (id: string) => call(s, "POST", `/api/items/${id}/move-to-team`, u.auth, { teamId: team.id, keyVersion: 1, folderId: null, wrappedItemKey: junk(), payloadEnc: junk(60_000), baseRevision: await revOf(id) });
    const notes = () => call(s, "PUT", `/api/teams/${team.id}/notes`, u.auth, { notesEnc: junk(60_000), keyVersion: 1 });
    // Room for one move and one change of the notes, not for more.
    drain((n) => n >= 1024 && gate.spendWrite(u.userId, sid, "elsewhere", n));
    drain((n) => n >= 70_000 && gate.spendWrite(u.userId, sid, team.id, n));
    expect(gate.writePaused(sid, team.id)).toBe(true);
    const paused = [await move(ids[0]!), await notes()];
    expect(paused.map((r) => r.status)).toEqual([429, 429]);
    for (const r of paused) expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    // Nothing of it went in.
    expect(await db.sql`select team_id from items where team_id is not null`).toEqual([]);
    expect((await db.sql`select notes_enc from teams where id = ${team.id}`)[0]!.notes_enc).toBeNull();
  });

  it("and are charged for what they write", async () => {
    const { s, u, gate, sid } = await world();
    const team = await makeTeam(s, u);
    const id = uuid();
    const made = await call(s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, wrappedItemKey: junk(), payloadEnc: junk(), baseRevision: null });
    const { revision } = (await made.json()) as { revision: number };
    const charged: number[] = [];
    const spendWrite = gate.spendWrite.bind(gate);
    gate.spendWrite = (user, session, space, bytes) => {
      if (space === team.id && session === sid) charged.push(bytes);
      return spendWrite(user, session, space, bytes);
    };
    expect((await call(s, "POST", `/api/items/${id}/move-to-team`, u.auth, { teamId: team.id, keyVersion: 1, folderId: null, wrappedItemKey: junk(), payloadEnc: junk(60_000), baseRevision: revision })).status).toBe(200);
    expect((await call(s, "PUT", `/api/teams/${team.id}/notes`, u.auth, { notesEnc: junk(90_000), keyVersion: 1 })).status).toBe(204);
    expect(charged).toHaveLength(2);
    expect(charged[0]).toBeGreaterThan(60_000);
    expect(charged[1]).toBeGreaterThan(90_000);
  });

  describe("key changes", () => {
    const change = async (w: Awaited<ReturnType<typeof world>>, admin: U, teamId: string, members: U[], removeUserIds: string[] = []) => {
      const [t] = await db.sql`select revision::int as revision, key_version from teams where id = ${teamId}`;
      const items = await db.sql`select id from items where team_id = ${teamId}`;
      return call(w.s, "POST", `/api/teams/${teamId}/rotate`, admin.auth, {
        baseRevision: t!.revision, keyVersion: Number(t!.key_version) + 1, nameEnc: junk(), notesEnc: junk(), rosterEnc: junk(), keyLink: junk(), removeUserIds,
        members: members.map((m) => ({ userId: m.userId, wrappedTeamKey: sealed() })), items: items.map((i) => ({ id: i.id, wrappedItemKey: junk(), payloadEnc: junk(60_000) })), folders: [],
      });
    };

    it("have a limit of their own, that a removal goes over", async () => {
      const w = await world();
      const team = await makeTeam(w.s, w.u);
      const member = await fullMember(w.s, w.u, team, "member@example.com");
      expect((await call(w.s, "PUT", `/api/items/${uuid()}`, w.u.auth, { folderId: null, wrappedItemKey: junk(), payloadEnc: junk(60_000), baseRevision: null, teamId: team.id, keyVersion: 1 })).status).toBe(201);
      // Everything else used up: a key change doesn't care.
      drain((n) => w.gate.spendWrite(w.u.userId, w.sid, team.id, n));
      expect((await change(w, w.u, team.id, [w.u, member])).status).toBe(200);
      drain((n) => w.gate.spendKeyChange(w.u.userId, w.sid, n));
      const before = await db.sql`select key_version, revision from teams where id = ${team.id}`;
      const r = await change(w, w.u, team.id, [w.u, member]);
      expect(r.status).toBe(429);
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(await db.sql`select key_version, revision from teams where id = ${team.id}`).toEqual(before);
      // Naming someone who isn't in the team is no removal.
      expect((await change(w, w.u, team.id, [w.u, member], [uuid()])).status).toBe(429);
      expect((await change(w, w.u, team.id, [w.u], [member.userId])).status).toBe(200);
      expect(await db.sql`select 1 from team_members where team_id = ${team.id} and user_id = ${member.userId}`).toHaveLength(0);
    });

    it("that are refused for another reason cost nothing", async () => {
      const w = await world();
      const team = await makeTeam(w.s, w.u);
      const spent: number[] = [];
      const spend = w.gate.spendKeyChange.bind(w.gate);
      w.gate.spendKeyChange = (a, b, n) => (spent.push(n), spend(a, b, n));
      expect((await change(w, w.u, team.id, [])).status).toBe(409);
      expect(spent).toEqual([]);
      expect((await change(w, w.u, team.id, [w.u])).status).toBe(200);
      expect(spent).toHaveLength(1);
    });

    it("one session can't use up those of the owner's other sessions", () => {
      const gate = syncGate(() => new Date(0));
      drain((n) => gate.spendKeyChange("u", "stolen", n));
      expect(gate.spendKeyChange("u", "own", 64 * MIB)).toBe(true);
      expect(ACCOUNT_LIMIT_FACTOR).toBeGreaterThan(1);
    });
  });
});

describe("the vault list that comes with a sync (finding 18)", () => {
  it("counts towards what the session may fetch, also in the answer to a refused save", async () => {
    const { s, u, gate, putList, sid } = await world();
    expect((await putList(u.auth, junk(200_000), 0)).status).toBe(200);
    const sync = () => call(s, "GET", "/api/sync?since=0", u.auth);
    expect((await sync()).status).toBe(200);
    // What is left is enough for the sync itself, not for the list.
    drain((n) => n >= 128 * 1024 && gate.spend(u.userId, sid, null, n));
    expect((await sync()).status).toBe(429);
    expect((await putList(u.auth, junk(), 0)).status).toBe(429);
  });

  it("is charged at its size", async () => {
    const { s, u, gate, putList } = await world();
    const spent: number[] = [];
    const spend = gate.spend.bind(gate);
    gate.spend = (a, b, space, n) => (space === null && spent.push(n), spend(a, b, space, n));
    await call(s, "GET", "/api/sync", u.auth);
    expect((await putList(u.auth, junk(200_000), 0)).status).toBe(200);
    await call(s, "GET", "/api/sync", u.auth);
    expect(spent[1]! - spent[0]!).toBeGreaterThan(200_000);
    expect((await putList(u.auth, junk(), 0)).status).toBe(409);
    expect(spent[2]).toBeGreaterThan(200_000);
  });
});
