import { describe, expect, it } from "vitest";
import { generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, VaultAccount, type CheckSession } from "../src/index.js";
import { FakeServer } from "./fake-api.js";

// Security review 2026-12-25, eighth round: someone with only an admin's session, and a member who keeps saving.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const B = "0190a0a0-0000-7000-8000-0000000000b2";
const M = "0190a0a0-0000-7000-8000-0000000000c3";
const EMAIL: Record<string, string> = { [A]: "a@example.com", [B]: "b@example.com", [M]: "m@example.com" };
const JUNK = "v1.AAAAAAAAAAAAAAAA.AAAA";
const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);
const outcome = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; message: string }) => e.code ?? e.message);

/** A's team with B and M. `signatures`: the server checks them (off: an older server). */
async function world(signatures = true) {
  const server = new FakeServer();
  server.teamSignatures = signatures;
  const keys: Record<string, Uint8Array> = {};
  for (const u of [A, B, M]) {
    server.addUser(u, EMAIL[u]!);
    keys[u] = generateKey();
  }
  const open = (u: string, storage = new MemoryStorage()) =>
    VaultAccount.open({ signedRosters: true, rotateSignKey: true, api: server.client(u), storage, userId: u, accountKey: keys[u]!, userKeys: server.user(u).keys });
  const [a, m, b] = [await open(A), await open(M), await open(B)];
  const teamId = await a.createTeam("Ops");
  for (const [x, id] of [[m, M], [b, B]] as const) {
    await a.invite(teamId, EMAIL[id]!);
    await x.acceptInvite((await x.invites())[0]!.id);
    await x.sync();
    const c = await a.confirm(teamId, id);
    const mine = await x.checkWithAdmin(teamId);
    expect(await mine.submit(readOut(mine, c))).toBe(true);
    expect(await c.submit(readOut(c, mine))).toBe(true);
    await c.commit();
    await a.sync();
    await x.sync();
  }
  await a.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "Router" }), null);
  for (const d of [a, m, b]) await d.sync();
  /** With `u`'s session only: a list nobody can open, through a role change that changes nothing. */
  const junkList = (u = A) => {
    const t = server.team(teamId);
    return server.client(u).setMemberRole(teamId, u, { role: "admin", rosterSeq: t.rosterSeq! + 1, keyVersion: t.space.keyVersion, rosterEnc: JUNK });
  };
  const names = (v: VaultAccount) => v.team(teamId)?.vault.items().map((i) => i.payload.name);
  return { server, open, a, b, m, teamId, junkList, names };
}

describe("team changes are signed", () => {
  it("the app announces itself on its first sync, once, and everything it does goes through", async () => {
    const w = await world();
    expect(w.server.signers.has(A)).toBe(true);
    expect(w.server.calls.filter((c) => c === `${A} signsTeamChanges`)).toHaveLength(1);
    expect(await outcome(w.junkList())).toBe("upgrade_required");
    await w.a.setRole(w.teamId, M, "admin");
    await w.a.remove(w.teamId, B);
    expect(w.server.team(w.teamId).members.has(B)).toBe(false);
  });

  it("so are stopping someone's access, giving it back, removing someone who waits, and leaving (ninth round)", async () => {
    const w = await world();
    const plain = w.server.client(A);
    expect(await outcome(plain.suspendMember(w.teamId, B))).toBe("upgrade_required");
    expect(await outcome(plain.unsuspendMember(w.teamId, B))).toBe("upgrade_required");
    expect(await outcome(plain.removeMember(w.teamId, B))).toBe("upgrade_required");
    expect(await outcome(plain.removeMember(w.teamId, A))).toBe("upgrade_required");
    w.server.team(w.teamId).members.get(B)!.suspended = true;
    await w.a.giveAccessBack(w.teamId, B);
    expect(w.server.team(w.teamId).members.get(B)!.suspended).toBe(false);
    await w.a.remove(w.teamId, B);
    await w.a.invite(w.teamId, EMAIL[B]!);
    await w.b.acceptInvite((await w.b.invites())[0]!.id);
    await w.a.remove(w.teamId, B);
    expect(w.server.team(w.teamId).members.has(B)).toBe(false);
    await w.a.setRole(w.teamId, M, "admin");
    await w.a.leave(w.teamId);
    expect(w.server.team(w.teamId).members.has(A)).toBe(false);
  });

  it("an older server is asked nothing", async () => {
    const w = await world(false);
    await w.a.remove(w.teamId, B);
    expect(w.server.calls.filter((c) => c.endsWith("signsTeamChanges"))).toEqual([]);
  });

  it("a locked account signs nothing", async () => {
    const w = await world();
    const r = { method: "POST", path: "/x", accessToken: "t", body: "{}" };
    expect(await w.a.signTeamChange(r)).toEqual(expect.any(String));
    w.a.lock();
    expect(await w.a.signTeamChange(r)).toBeNull();
  });
});

describe("a team already stuck behind a list nobody can open, added with the admin's session", () => {
  /** As it was before the account signed anything. */
  const stuck = async () => {
    const w = await world();
    w.server.signers.clear();
    await w.junkList();
    return w;
  };

  it("repairs itself on the admin's next sync, and everybody goes on", async () => {
    const w = await stuck();
    await w.a.sync();
    expect(w.server.team(w.teamId).space.keyVersion).toBe(2);
    expect(w.a.team(w.teamId)?.lastError).toBeNull();
    await w.b.sync();
    expect(w.b.team(w.teamId)?.lastError).toBeNull();
    expect(w.names(w.b)).toEqual(["Router"]);
    await w.a.remove(w.teamId, B);
    expect(w.server.team(w.teamId).members.has(B)).toBe(false);
    // Once: not a new key on every sync.
    const v = w.server.team(w.teamId).space.keyVersion;
    await w.a.sync();
    await w.a.sync();
    expect(w.server.team(w.teamId).space.keyVersion).toBe(v);
  });

  it("from a new device too", async () => {
    const w = await stuck();
    const fresh = await w.open(A);
    await fresh.sync();
    await fresh.sync();
    await fresh.remove(w.teamId, B);
    expect(w.server.team(w.teamId).members.has(B)).toBe(false);
    expect(w.names(fresh)).toEqual(["Router"]);
  });

  it("a list another admin added is left alone by it", async () => {
    const w = await world();
    await w.a.setRole(w.teamId, M, "admin");
    for (const d of [w.a, w.m]) await d.sync();
    w.server.signers.clear();
    await w.junkList(M);
    const rows = w.server.team(w.teamId).rosters.length;
    await w.a.sync();
    expect(w.server.team(w.teamId).rosters).toHaveLength(rows);
    expect(w.server.team(w.teamId).space.keyVersion).toBe(1);
  });
});

describe("a member who saves all the time", () => {
  it("can't keep an admin from removing them", async () => {
    const w = await world();
    const { server, teamId } = w;
    const seen: string[] = [];
    // M saves in the middle of every key change, as fast as those come.
    server.rotateGate = async () => {
      await w.m.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "again" }), null);
      await w.m.team(teamId)!.vault.sync();
      seen.push(w.m.team(teamId)!.vault.status().lastError?.code ?? "saved");
    };
    expect(await outcome(w.a.remove(teamId, B))).toBe("ok");
    expect(server.calls.filter((c) => c.includes("holdTeamWrites"))).toHaveLength(1);
    // Saved until held, then kept waiting.
    expect(seen).toEqual(["saved", "saved", "rate_limited"]);
    server.rotateGate = null;
    // Nothing M saved is lost: what waited goes up under the new key.
    await w.m.sync();
    await w.m.sync();
    expect(w.names(w.m)).toEqual(["Router", "again", "again", "again"]);
    expect(w.m.team(teamId)!.vault.rejected()).toEqual([]);
    expect(server.team(teamId).space.itemRows.size).toBe(4);
  });

  it("on an older server the key change goes on as before", async () => {
    const w = await world(false);
    w.server.failRotations = 3;
    expect(await outcome(w.a.remove(w.teamId, B))).toBe("ok");
  });
});
