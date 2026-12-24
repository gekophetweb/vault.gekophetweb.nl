import { describe, expect, it } from "vitest";
import {
  createSignKeys,
  createUserKeys,
  decryptAnyRoster,
  encryptSignedRoster,
  generateKey,
  newItemPayload,
  openSignKeys,
  openTeamKey,
  openUserKeys,
  rosterHash,
  signEncryptionKey,
  signRoster,
  toB64url,
  type RosterMember,
  type SignedRoster,
} from "@vault/core";
import { ADMIN_CANT_CHECK, MEMBER_KEY_MISMATCH, MemoryStorage, TRUSTED_MEMBER_MISSING, VaultAccount, type AccountApi, type CheckSession } from "../src/index.js";
import type { SpaceListSync } from "../src/space-list-sync.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-24, fifth round. The server is hostile here, and works with a removed member (X).
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const X = "0190a0a0-0000-7000-8000-0000000000c3";
const D = "0190a0a0-0000-7000-8000-0000000000d4";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [X]: "x@example.com", [D]: "d@example.com" };

const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

function world() {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B, X, D]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  const open = (u: string, storage = new MemoryStorage(), api: AccountApi = server.client(u)) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api, storage, userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys });
  const keyOf = async (teamId: string, u: string, v: number) =>
    openTeamKey(await openUserKeys(keys[u]!, server.user(u).keys!), server.team(teamId).members.get(u)!.wrappedTeamKey!, { teamId, keyVersion: v }, u);
  return { server, keys, open, keyOf };
}

async function join(a: VaultAccount, m: VaultAccount, teamId: string, id: string) {
  await a.invite(teamId, EMAIL[id]!);
  await m.acceptInvite((await m.invites())[0]!.id);
  await m.sync();
  const c = await a.confirm(teamId, id);
  const s = await m.checkWithAdmin(teamId);
  expect(await s.submit(readOut(s, c))).toBe(true);
  expect(await c.submit(readOut(c, s))).toBe(true);
  await c.commit();
  await m.sync();
}

describe("a member's second device that never heard of the team", () => {
  /**
   * X, then B on a laptop, joined under key 1; X was removed, so the team is on key 2. The server keeps B's space list
   * from B's phone and offers it an invite. `asPhone` runs something with the server showing the team as it was before
   * the removal; the admin's device sees the truth throughout.
   */
  async function setup() {
    const w = world();
    const phone = await w.open(B);
    const a = await w.open(A);
    const laptop = await w.open(B);
    for (const d of [phone, laptop, phone, laptop]) await d.sync();
    let phoneList = structuredClone(w.server.user(B).spaceList);
    const x = await w.open(X);
    const teamId = await a.createTeam("Ops");
    await join(a, x, teamId, X);
    await join(a, laptop, teamId, B);
    const t = w.server.team(teamId);
    const old = { lists: t.rosters.length, row: { ...t.members.get(B)! }, name: t.nameEnc };
    await a.remove(teamId, X);
    await laptop.sync();
    expect(laptop.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });

    let phoneRow: ReturnType<typeof t.members.get> = undefined;
    const asPhone = async <T>(fn: () => Promise<T>, o: { truth?: boolean } = {}): Promise<T> => {
      const u = w.server.user(B);
      const real = { row: t.members.get(B)!, rosters: t.rosters, seq: t.rosterSeq, enc: t.rosterEnc, name: t.nameEnc, v: t.space.keyVersion, list: u.spaceList };
      u.spaceList = phoneList;
      if (!o.truth) {
        t.rosters = t.rosters.slice(0, old.lists);
        t.rosterSeq = old.lists;
        t.rosterEnc = t.rosters.at(-1)!.rosterEnc;
        t.nameEnc = old.name;
        t.space.keyVersion = 1;
        if (phoneRow) t.members.set(B, phoneRow);
        else t.members.delete(B);
      }
      try {
        return await fn();
      } finally {
        phoneList = u.spaceList;
        if (!o.truth) phoneRow = t.members.get(B);
        t.members.set(B, real.row);
        Object.assign(t, { rosters: real.rosters, rosterSeq: real.seq, rosterEnc: real.enc, nameEnc: real.name });
        t.space.keyVersion = real.v;
        u.spaceList = real.list;
      }
    };
    w.server.invites.push({ id: "0190a0a0-0000-7000-8000-00000000dead", teamId, email: EMAIL[B]!, expiresAt: "2027-01-01T00:00:00.000Z" });
    await asPhone(async () => {
      await phone.acceptInvite((await phone.invites())[0]!.id);
      await phone.sync();
    });
    const showConfirmed = () => void (phoneRow = { ...old.row });
    return { w, a, phone, laptop, teamId, t, asPhone, showConfirmed };
  }

  it("refuses a check when the server leaves out which list the admin's code is tied to", async () => {
    const { phone, teamId, t, asPhone } = await setup();
    t.confirmingAdmins.set(B, A);
    t.confirmingLists.delete(B);
    await expect(asPhone(() => phone.checkWithAdmin(teamId))).rejects.toMatchObject({ code: ADMIN_CANT_CHECK });
  });

  it("shown as confirmed on the old lists, never matches the code of the admin's 'Check with'", async () => {
    const { a, phone, teamId, asPhone, showConfirmed } = await setup();
    showConfirmed();
    await asPhone(() => phone.sync());
    const onPhone = await asPhone(() => phone.checkWithAdmin(teamId));
    const onAdmin = await a.checkMember(teamId, B);
    expect(await asPhone(() => onPhone.submit(readOut(onPhone, onAdmin)))).toBe(false);
    expect(await asPhone(() => onPhone.submitQr(onAdmin.qr))).toBe(false);
    await asPhone(() => phone.sync());
    expect(phone.team(teamId)?.trustState).not.toBe("trusted");
  });

  it("the number of the list named as if the admin were confirming, never matches it either", async () => {
    const { a, phone, teamId, t, asPhone } = await setup();
    t.confirmingAdmins.set(B, A);
    t.confirmingLists.set(B, t.rosterSeq!);
    const onPhone = await asPhone(() => phone.checkWithAdmin(teamId));
    const onAdmin = await a.checkMember(teamId, B);
    expect(await asPhone(() => onPhone.submit(readOut(onPhone, onAdmin)))).toBe(false);
  });

  it("shown the newest lists during the check only, isn't put back on the old key after it", async () => {
    const { a, phone, teamId, asPhone, showConfirmed } = await setup();
    showConfirmed();
    await asPhone(() => phone.sync());
    const onPhone = await asPhone(() => phone.checkWithAdmin(teamId), { truth: true });
    const onAdmin = await a.checkMember(teamId, B);
    await asPhone(() => onPhone.submit(readOut(onPhone, onAdmin))).catch(() => undefined);
    await asPhone(() => phone.sync());
    const team = phone.team(teamId);
    if (team?.trustState === "trusted") expect(team.keyVersion).toBe(2);
    if (team) await expect(team.vault.saveItem(null, newItemPayload({ name: "Bank", password: "new" }), null).then(() => team.keyVersion)).resolves.toBe(2);
  });

  it("on an honest server the check opens the team on the newest key", async () => {
    const { a, phone, teamId, asPhone } = await setup();
    await asPhone(() => phone.sync(), { truth: true });
    const onPhone = await asPhone(() => phone.checkWithAdmin(teamId), { truth: true });
    const onAdmin = await a.checkMember(teamId, B);
    expect(await asPhone(() => onPhone.submit(readOut(onPhone, onAdmin)), { truth: true })).toBe(true);
    expect(await onAdmin.submit(readOut(onAdmin, onPhone))).toBe(true);
    await asPhone(() => phone.sync(), { truth: true });
    expect(phone.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });
  });
});

describe("a check when another admin signed the newest list", () => {
  it("opens the team, keeps it open, and a new device takes it over", async () => {
    const w = world();
    const a = await w.open(A);
    const x = await w.open(X);
    const storage = new MemoryStorage();
    const b = await w.open(B, storage);
    const teamId = await a.createTeam("Ops");
    await join(a, x, teamId, X);
    await a.setRole(teamId, X, "admin");
    // Confirmed by A; B's device never does the check.
    await a.invite(teamId, EMAIL[B]!);
    await b.acceptInvite((await b.invites())[0]!.id);
    await b.sync();
    const c = await a.confirm(teamId, B);
    const s = await b.checkWithAdmin(teamId);
    await c.submit(readOut(c, s));
    await c.commit();
    await x.sync();
    await join(x, await w.open(D), teamId, D);
    const newest = w.server.team(teamId).rosters.at(-1)!;
    expect(newest.by).toBe(X);
    await a.sync();

    await b.sync();
    expect(b.team(teamId)?.trustState).not.toBe("trusted");
    const onB = await b.checkWithAdmin(teamId);
    expect(onB.admin.userId).toBe(A);
    const onA = await a.checkMember(teamId, B);
    expect(await onB.submit(readOut(onB, onA))).toBe(true);
    for (let i = 0; i < 2; i++) await b.sync();
    expect(b.team(teamId)?.trustState).toBe("trusted");
    expect(storage.teamsSnapshot(B)?.spaceList?.entries[teamId]?.trust?.s).toBe(newest.seq);
    b.close();
    for (const store of [storage, new MemoryStorage()]) {
      const again = await w.open(B, store);
      await again.sync();
      expect(again.team(teamId)?.trustState).toBe("trusted");
      again.close();
    }
  });
});

describe("a member list from before 0.1.32 with someone only under another spelling of their id", () => {
  /** Former admin B signed X into the list in capitals only, and A's account trusted it with an older app. */
  async function planted() {
    const w = world();
    const storage = new MemoryStorage();
    const a0 = await w.open(A, storage);
    const b = await w.open(B);
    const teamId = await a0.createTeam("Ops");
    await join(a0, b, teamId, B);
    await a0.setRole(teamId, B, "admin");
    const t = w.server.team(teamId);
    const ref = { teamId, keyVersion: 1 };
    const key = await w.keyOf(teamId, A, 1);
    const cur = (await decryptAnyRoster(key, ref, t.rosters.at(-1)!.rosterEnc)) as SignedRoster;
    const enc = await createUserKeys(w.keys[X]!);
    const sig = await createSignKeys(w.keys[X]!);
    w.server.user(X).keys = { ...enc.upload, ...sig.upload, keySig: signEncryptionKey(sig.keys, X, enc.keys.publicKey) };
    const id = X.toUpperCase();
    const entry: RosterMember = { userId: id, publicKey: toB64url(enc.keys.publicKey), signPublicKey: toB64url(sig.keys.publicKey), keySig: signEncryptionKey(sig.keys, id, enc.keys.publicKey), role: "member" };
    const dto = w.server.user(B).keys!;
    const signer = await openSignKeys(w.keys[B]!, { signPublicKey: dto.signPublicKey!, signPrivateKeyEnc: dto.signPrivateKeyEnc! });
    const list = await signRoster({ teamId, seq: cur.body.seq + 1, keyVersion: 1, prevHash: await rosterHash(cur), members: [...cur.body.members, entry], signer: B }, key, signer);
    t.rosterEnc = await encryptSignedRoster(key, ref, list);
    t.rosterSeq = list.body.seq;
    t.rosters.push({ seq: list.body.seq, keyVersion: 1, rosterEnc: t.rosterEnc, by: B });
    t.members.set(X, { role: "member", status: "confirmed", wrappedTeamKey: null });
    const inner = a0 as unknown as { lists: SpaceListSync; saveCache(): Promise<void> };
    inner.lists.setTrust(teamId, { ...inner.lists.entry(teamId)!.trust!, s: list.body.seq, h: await rosterHash(list) });
    await inner.saveCache();
    a0.close();
    const a = await w.open(A, storage);
    await a.sync();
    expect(a.team(teamId)?.trustState).toBe("trusted");
    return { w, a, teamId, t };
  }

  it("a key change stops on them instead of sending them the new key", async () => {
    const { a, teamId, t } = await planted();
    await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: MEMBER_KEY_MISMATCH });
    expect(t.space.keyVersion).toBe(1);
    expect(t.members.get(X)!.wrappedTeamKey).toBeNull();
  });

  it("hidden by the server, they stop it too", async () => {
    const { w, a, teamId, t } = await planted();
    w.server.hideFromMembers.add(X);
    await expect(a.remove(teamId, B)).rejects.toMatchObject({ code: TRUSTED_MEMBER_MISSING });
    expect(t.space.keyVersion).toBe(1);
  });

  it("removing them works, and the next list doesn't hold them", async () => {
    const { w, a, teamId, t } = await planted();
    await a.remove(teamId, X);
    expect(t.space.keyVersion).toBe(2);
    const list = (await decryptAnyRoster(await w.keyOf(teamId, A, 2), { teamId, keyVersion: 2 }, t.rosters.at(-1)!.rosterEnc)) as SignedRoster;
    expect(list.body.members.map((m) => m.userId)).toEqual([A, B]);
  });
});
