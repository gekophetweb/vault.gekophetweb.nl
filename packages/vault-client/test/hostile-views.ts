import { expect } from "vitest";
import { decryptTeamItem, generateKey, newItemPayload, openTeamKey, openUserKeys } from "@vault/core";
import { MemoryStorage, VaultAccount, type AccountApi, type CheckSession } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";

/* A hostile server that shows each device its own (earlier) state (security audit 2026-12-28, fourteenth round). */

export const [A, B, C, E] = ["a1", "b2", "c3", "e5"].map((x) => `0190a0a0-0000-7000-8000-0000000000${x}`) as [string, string, string, string];
export const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [C]: "c@example.com", [E]: "e@example.com" };
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

export type ListDto = { enc: string; revision: number } | null;
/** What the server shows one device: its own space list slot, and whether it lists any team. */
export type View = { list: ListDto; teams: boolean };

/** The honest client of `u`, but with the space list of `view` and (without `view.teams`) no team at all. */
export function viewed(server: FakeServer, u: string, view: View): AccountApi {
  const api = server.client(u);
  return {
    ...api,
    sync: async (since, epoch) => {
      const r = await api.sync(since, epoch);
      return { ...r, teams: view.teams ? r.teams! : [], spaceList: clone(view.list) };
    },
    listTeams: async () => {
      const r = await api.listTeams();
      return view.teams ? r : { ...r, teams: [] };
    },
    putSpaceList: async (b) => {
      view.list = { enc: b.enc, revision: b.baseRevision + 1 };
      return { revision: view.list.revision };
    },
    spaceLists: async () => ({ lists: [], more: false }),
  };
}

/** A admin; the others members, all checked with A. Real vouching (no automatic answers). */
export async function team(users: string[] = [A, B, C], now?: () => Date) {
  autoVouchNewDevices(false);
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  const acct: Record<string, VaultAccount> = {};
  const open = (u: string, storage = new MemoryStorage(), api?: AccountApi) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: api ?? server.client(u), storage, userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys, ...(now ? { now } : {}) });
  for (const u of users) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
    acct[u] = await open(u);
  }
  const a = acct[A]!;
  const id = await a.createTeam("Ops");
  const join = async (teamId: string, u: string) => {
    const m = acct[u]!;
    await a.invite(teamId, EMAIL[u]!);
    await m.acceptInvite((await m.invites()).find((i) => i.teamId === teamId)!.id);
    const check = await a.confirm(teamId, u);
    const mine = await m.checkWithAdmin(teamId);
    expect(await mine.submit(readOut(mine, check))).toBe(true);
    expect(await check.submit(readOut(check, mine))).toBe(true);
    await check.commit();
    await a.sync();
    await m.sync();
  };
  for (const u of users.filter((x) => x !== A)) await join(id, u);
  const t = server.team(id);
  const snap = (u: string) => ({
    spaceList: clone(server.user(u).spaceList), wrapped: t.members.get(u)!.wrappedTeamKey, role: t.members.get(u)!.role, keyVersion: t.space.keyVersion,
    rosters: clone(t.rosters), rosterSeq: t.rosterSeq, rosterEnc: t.rosterEnc, rows: t.space.backup(), nameEnc: t.nameEnc,
  });
  /** The team (not the space list) as `s` had it, for `u`. */
  const replayTeam = (u: string, s: ReturnType<typeof snap>) => {
    t.members.set(u, { role: s.role, status: "confirmed", wrappedTeamKey: s.wrapped });
    t.space.keyVersion = s.keyVersion;
    t.space.restore(s.rows);
    t.rosters = clone(s.rosters);
    t.rosterSeq = s.rosterSeq;
    t.rosterEnc = s.rosterEnc;
    t.nameEnc = s.nameEnc;
  };
  const tryWrite = async (x: VaultAccount) => {
    const from = t.space.writeSpaces.length;
    await x.team(id)?.vault.saveItem(null, newItemPayload({ name: "Secret" }), null).catch(() => undefined);
    await x.sync();
    return t.space.writeSpaces.slice(from).filter((w) => w.call !== "sync").map((w) => w.keyVersion);
  };
  /** The names of the items in the team that `u` reads with nothing but the team key 1 sealed to them (`wrapped`) and the server's rows. */
  const readWithKey1 = async (u: string, wrapped: string) => {
    const ref = { teamId: id, keyVersion: 1 };
    const key = await openTeamKey(await openUserKeys(keys[u]!, server.user(u).keys!), wrapped, ref, u);
    const names: string[] = [];
    for (const i of t.space.itemRows.values()) {
      const p = await decryptTeamItem(key, ref, i.id, i.wrappedItemKey, i.payloadEnc).catch(() => null);
      if (p) names.push(p.name);
    }
    return names;
  };
  return { server, keys, acct, open, a, id, t, join, snap, replayTeam, tryWrite, readWithKey1 };
}
