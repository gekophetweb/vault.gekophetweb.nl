import { describe, expect, it } from "vitest";
import {
  decryptAnyRoster,
  encryptSignedRoster,
  generateKey,
  newItemPayload,
  openSignKeys,
  openTeamKey,
  openUserKeys,
  rosterHash,
  signRoster,
  type SignedRoster,
} from "@vault/core";
import { CONFLICT_FIELD, MemoryStorage, VaultAccount, type CheckSession } from "../src/index.js";
import { FakeServer, autoVouchNewDevices } from "./fake-api.js";

// Security review 2026-12-24, sixth round.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const X = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [X]: "x@example.com" };

const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

function world() {
  const server = new FakeServer();
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B, X]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  const open = (u: string) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage: new MemoryStorage(), userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys });
  return { server, keys, open };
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

describe("a removed admin who works with the server", () => {
  it("can't match the code of 'Check with' by adding lists of their own up to the same number", async () => {
    autoVouchNewDevices(false);
    try {
      const w = world();
      // B's phone never hears of the team; the laptop does.
      const phone = await w.open(B);
      const a = await w.open(A);
      const laptop = await w.open(B);
      for (const d of [phone, laptop, phone, laptop]) await d.sync();
      let phoneList = structuredClone(w.server.user(B).spaceList);
      const x = await w.open(X);
      const teamId = await a.createTeam("Ops");
      await join(a, x, teamId, X);
      await a.setRole(teamId, X, "admin");
      await join(a, laptop, teamId, B);
      const t = w.server.team(teamId);

      // What X keeps from when they were an admin: the team key of then, and their signing key.
      const ref = { teamId, keyVersion: 1 };
      const oldKey = await openTeamKey(await openUserKeys(w.keys[X]!, w.server.user(X).keys!), t.members.get(X)!.wrappedTeamKey!, ref, X);
      const signKeys = await openSignKeys(w.keys[X]!, w.server.user(X).keys as Parameters<typeof openSignKeys>[1]);
      const old = { row: { ...t.members.get(B)! }, name: t.nameEnc, lists: [...t.rosters] };
      await a.remove(teamId, X);
      await laptop.sync();
      expect(laptop.team(teamId)).toMatchObject({ trustState: "trusted", keyVersion: 2 });

      // X signs lists on top of the last one that has them as an admin, until the number is that of the real newest one.
      const fork = [...old.lists];
      while (fork.length < t.rosterSeq!) {
        const last = (await decryptAnyRoster(oldKey, ref, fork.at(-1)!.rosterEnc)) as SignedRoster;
        const next = await signRoster(
          { teamId, seq: last.body.seq + 1, keyVersion: 1, prevHash: await rosterHash(last), members: last.body.members, signer: X },
          oldKey,
          signKeys,
        );
        fork.push({ ...fork.at(-1)!, seq: next.body.seq, keyVersion: 1, rosterEnc: await encryptSignedRoster(oldKey, ref, next) });
      }
      expect(fork).toHaveLength(t.rosterSeq!);
      expect(fork.length).toBeGreaterThan(old.lists.length);

      /** Runs `fn` with the server showing X's lists and the old key, as it does to the phone only. */
      let phoneRow: ReturnType<typeof t.members.get> = undefined;
      const asPhone = async <T>(fn: () => Promise<T>): Promise<T> => {
        const u = w.server.user(B);
        const real = { row: t.members.get(B)!, rosters: t.rosters, seq: t.rosterSeq, enc: t.rosterEnc, name: t.nameEnc, v: t.space.keyVersion, list: u.spaceList };
        u.spaceList = phoneList;
        Object.assign(t, { rosters: fork, rosterSeq: fork.length, rosterEnc: fork.at(-1)!.rosterEnc, nameEnc: old.name });
        t.space.keyVersion = 1;
        if (phoneRow) t.members.set(B, phoneRow);
        else t.members.delete(B);
        try {
          return await fn();
        } finally {
          phoneList = u.spaceList;
          phoneRow = t.members.get(B);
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
      phoneRow = { ...old.row };
      await asPhone(() => phone.sync());

      const onPhone = await asPhone(() => phone.checkWithAdmin(teamId));
      const onAdmin = await a.checkMember(teamId, B);
      expect(onPhone.admin.userId).toBe(A);
      expect(await asPhone(() => onPhone.submit(readOut(onPhone, onAdmin)))).toBe(false);
      expect(await asPhone(() => onPhone.submitQr(onAdmin.qr))).toBe(false);
      await asPhone(() => phone.sync());
      expect(phone.team(teamId)?.trustState).not.toBe("trusted");
    } finally {
      autoVouchNewDevices(true);
    }
  });
});

describe("an item that says it is a conflict copy", () => {
  it.each(["?", "#", "../../\t/evil.example", "", "x"])("of %j, which is no item id, isn't shown as one", async (value) => {
    const { open } = world();
    const vault = (await open(A)).personal;
    const id = await vault.saveItem(null, newItemPayload({ name: "Planted", fields: [{ name: CONFLICT_FIELD, value, hidden: false }] }), null);
    const item = vault.items().find((i) => i.id === id)!;
    expect(item.payload.name).toBe("Planted");
    expect(item.conflictOf).toBeUndefined();
  });

  it("of an item id still is", async () => {
    const { open } = world();
    const vault = (await open(A)).personal;
    const id = await vault.saveItem(null, newItemPayload({ name: "Copy", fields: [{ name: CONFLICT_FIELD, value: A, hidden: false }] }), null);
    expect(vault.items().find((i) => i.id === id)!.conflictOf).toBe(A);
  });
});
