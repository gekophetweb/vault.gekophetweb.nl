import { beforeEach, describe, expect, it } from "vitest";
import { newItemPayload, type ItemPayload } from "@vault/core";
import type { SpaceCrypto } from "../../../packages/vault-client/src/index.js";
import { setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { another, backup, join, person, restore, type Device } from "./helpers/device.js";

// Security audit 2026-12-31, sixteenth round: passwords that were lost, with the real client and the real server.
const { db } = withTestDb();
const FULL = 64 * 1024 * 1024;
const login = (name: string, password: string) => newItemPayload({ name, password });
let s: Setup;
beforeEach(() => void (s = setup(db)));

describe("a restored backup, after a thief put an item in the trash (finding 1)", () => {
  const JUNK = `v1.${"A".repeat(16)}.${"A".repeat(40)}`;
  const end = async (laptop: Device, phone: Device, password: string) => {
    await restore(db);
    s.now.t += 2 * 3_600_000;
    for (const d of [laptop, phone, laptop, phone]) await d.sync(2);
    const fresh = await another(laptop);
    expect([laptop, phone, fresh].map((d) => d.passwords().has(password))).toEqual([true, true, true]);
  };
  it("keeps a password changed since the backup", async () => {
    const laptop = await person(s, "me@example.com");
    const v = laptop.account.personal;
    const id = await v.saveItem(null, login("Bank", "P1"), null);
    await laptop.sync(2);
    await backup(db);
    await v.saveItem(id, { ...v.items()[0]!.payload, password: "P2" }, null);
    await laptop.sync(2);
    const phone = await another(laptop);
    await laptop.api.deleteItem(id);
    await laptop.sync(2);
    await phone.sync(2);
    await end(laptop, phone, "P2");
  });
  it.each(["made since the backup", "with the thief's junk in the backup"])("keeps an item %s", async (kind) => {
    const laptop = await person(s, "me@example.com");
    const before = kind === "made since the backup";
    if (before) await backup(db);
    const id = await laptop.account.personal.saveItem(null, login("Bank", "P1"), null);
    await laptop.sync(2);
    const phone = await another(laptop);
    const revision = (await laptop.api.sync()).items.find((i) => i.id === id)!.revision;
    if (!before) await laptop.api.putItem(id, { folderId: null, wrappedItemKey: JUNK, payloadEnc: JUNK, baseRevision: revision, accountKeyVersion: 1 } as never);
    await laptop.api.deleteItem(id);
    if (!before) await backup(db);
    await laptop.sync(2);
    await phone.sync(2);
    await end(laptop, phone, "P1");
  });
});

it("an item that moved to a team since the backup, and was changed there, comes back in the team (finding 6)", async () => {
  const me = await person(s, "me@example.com");
  const team = await me.account.createTeam("Ops");
  await me.sync(1);
  const id = await me.account.personal.saveItem(null, login("Moved", "P1"), null);
  await me.sync(2);
  const phone = await another(me);
  await backup(db);
  await me.account.moveToTeam(id, team, null);
  await me.vault(team)!.saveItem(id, { ...me.vault(team)!.items()[0]!.payload, password: "P2" }, null);
  await me.vault(team)!.saveItem(null, login("Made", "Q1"), null);
  await me.sync(2);
  await phone.sync(2);
  await restore(db);
  await me.sync(3);
  await phone.sync(3);
  await me.sync(1);
  expect(me.vault(team)!.refused()).toEqual([]);
  const fresh = await another(me);
  expect([...fresh.passwords()].sort()).toEqual(["P1", "P2", "Q1"]);
  expect(fresh.vault(team)!.items().filter((i) => i.payload.password === "P2")).toHaveLength(1);
});

it("a save that the server refuses doesn't cover the one that was made meanwhile (finding 7)", async () => {
  const me = await person(s, "me@example.com");
  const v = me.account.personal;
  const now = () => v.items().find((i) => i.id === id)!;
  const id = await v.saveItem(null, login("Bank", "P0"), null);
  await v.saveItem(null, login("Other", "x"), null);
  await me.sync(2);
  await db.sql`update items set reserved_size = ${FULL} where id <> ${id}`;
  await v.saveItem(id, { ...now().payload, password: "P1", notes: "a longer note" }, null);
  me.net.on = (method, path) => {
    if (method !== "PUT" || !path.includes(id)) return;
    me.net.on = null;
    return async () => {
      await db.sql`update items set reserved_size = null`;
      await v.saveItem(id, { ...now().payload, password: "P2" }, null);
    };
  };
  await me.sync(3);
  expect(now().payload.password).toBe("P2");
  expect(now().payload.passwordHistory.map((x) => x.password)).toContain("P1");
  expect(v.refused()).toEqual([]);
  // An edit made on what is shown goes on from P2.
  await v.saveItem(id, { ...now().payload, notes: "another note" }, null, { builtOn: now() });
  await me.sync(2);
  expect((await another(me)).account.personal.items().find((i) => i.id === id)!.payload.password).toBe("P2");
});

it("an item the server had no room for stays in the trash where the user put it (finding 8)", async () => {
  const me = await person(s, "me@example.com");
  await me.account.personal.saveItem(null, login("Other", "x"), null);
  await me.sync(1);
  await db.sql`update items set reserved_size = ${FULL}`;
  const id = await me.account.personal.saveItem(null, login("Bank", "P1"), null);
  await me.sync(1);
  const trashed = () => me.account.personal.items().find((i) => i.id === id)!.deletedAt !== null;
  await me.account.personal.deleteItem(id);
  await me.sync(1);
  expect(trashed()).toBe(true);
  await me.restart();
  expect(trashed()).toBe(true);
  await me.account.personal.restoreItem(id);
  expect(trashed()).toBe(false);
  await db.sql`update items set reserved_size = null`;
  await me.sync(2);
});

it("a colleague's changed app can't fill the device with copies, and the user's own password stays (finding 9)", { timeout: 60_000 }, async () => {
  const alice = await person(s, "alice@example.com");
  const mallory = await person(s, "mallory@example.com");
  const team = await alice.account.createTeam("Ops");
  await alice.sync(1);
  await join(alice, mallory, team);
  const id = await alice.vault(team)!.saveItem(null, login("Bank", "ALICE"), null);
  await alice.sync(1);
  await mallory.sync(1);
  const crypto = (mallory.vault(team) as unknown as { key: SpaceCrypto }).key;
  const keyVersion = mallory.account.team(team)!.keyVersion;
  const was: ItemPayload = mallory.vault(team)!.items().find((i) => i.id === id)!.payload;
  for (let n = 1; n <= 14; n++) {
    const revision = (await mallory.api.teamSync(team)).items.find((i) => i.id === id)!.revision;
    const enc = await crypto.encryptItem(id, { ...was, password: `M${n}`, passwordHistory: [] });
    await mallory.api.putItem(id, { folderId: null, ...enc, baseRevision: revision, teamId: team, keyVersion } as never);
    await alice.sync(1);
  }
  const v = alice.vault(team)!;
  expect(v.refused().length).toBeLessThanOrEqual(5);
  const held = new Set(v.items().map((i) => i.payload.password));
  expect(held).toContain("ALICE");
  expect(held).toContain("M14");
  await alice.restart();
  await alice.sync(1);
  expect(alice.vault(team)!.items().map((i) => i.payload.password)).toContain("ALICE");
});
