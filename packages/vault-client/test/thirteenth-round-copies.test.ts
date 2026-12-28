import { describe, expect, it } from "vitest";
import { v5 as uuidv5 } from "uuid";
import { createTeamKey, encrypt, encryptTeamItem, generateKey, newItemPayload, utf8, wrapKey } from "@vault/core";
import { MemoryStorage, Vault, personalCrypto, spaceApi, teamCrypto, type VaultOptions } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security audit 2026-12-28, thirteenth round: good copies that went without a word (findings 1, 2, 8, 9, 11, 12, 15 to 17).
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const TEAM = "0190a0a0-0000-7000-8000-0000000000e5";
const JUNK = `v1.${"A".repeat(16)}.${"A".repeat(40)}`;
const HOUR = 3_600_000;
const ref = (keyVersion: number) => ({ teamId: TEAM, keyVersion });
type Kind = "mine" | "team";

function world(kind: Kind) {
  const api = new FakeApi();
  if (kind === "team") api.teamId = TEAM;
  const key = kind === "team" ? createTeamKey() : generateKey();
  const now = { t: Date.parse("2026-12-28T10:00:00Z") };
  const crypto = () => (kind === "team" ? teamCrypto(key, ref(1)) : personalCrypto(key));
  const open = (storage = new MemoryStorage(), more: Partial<VaultOptions> = {}) =>
    Vault.open({ api: spaceApi(api as never, api.teamId), storage, userId: A, spaceId: api.teamId ?? "personal", now: () => new Date(now.t), crypto: crypto(), ...more });
  const put = (id: string, row: { wrappedItemKey: string; payloadEnc: string }) => {
    const cur = api.itemRows.get(id) ?? { id, folderId: null, updatedAt: new Date(now.t).toISOString(), deletedAt: null, revision: 0 };
    api.itemRows.set(id, { ...cur, wrappedItemKey: row.wrappedItemKey, payloadEnc: row.payloadEnc, revision: ++api.revision });
  };
  const junk = (id: string) => put(id, { wrappedItemKey: JUNK, payloadEnc: JUNK });
  /** The team gets key 2; `payloadOf` is what the device that changed it had. */
  const rotate = async (from: Vault) => {
    const next = createTeamKey();
    api.rotate(2, { items: await Promise.all(from.items().map(async (i) => ({ id: i.id, ...(await encryptTeamItem(next, ref(2), i.id, i.payload)) }))) });
    return { next, take: (v: Vault) => v.unlock(teamCrypto(next, ref(2)), { previous: [teamCrypto(key, ref(1))] }), only: (v: Vault) => v.unlock(teamCrypto(next, ref(2))) };
  };
  return { api, key, now, open, put, junk, rotate, space: api.teamId ?? "personal" };
}
const setPassword = async (v: Vault, id: string, password: string) => {
  const item = v.items().find((i) => i.id === id)!;
  await v.saveItem(id, { ...item.payload, password }, item.folderId);
  await v.sync();
};
const settle = async (...vaults: Vault[]) => {
  for (let n = 0; n < 3; n++) for (const v of vaults) await v.sync();
};
const passwords = (v: Vault) => v.items().filter((i) => !i.deletedAt).map((i) => i.payload.password).sort();
const bank = (password = "p1") => newItemPayload({ name: "Bank", password });

/** Two devices with the same item; `phone` then has the newest save and `laptop` the one before it. */
async function two(kind: Kind) {
  const w = world(kind);
  const [laptop, phone] = [await w.open(), await w.open()];
  const id = await laptop.saveItem(null, bank("old"), null);
  await settle(laptop, phone);
  return { ...w, laptop, phone, id };
}

describe("a copy kept after a key change (finding 1)", () => {
  it("can still be saved after a lock, when the old key is gone", async () => {
    const w = await two("team");
    // The device that changes the key has only the older one: junk went over the newest.
    await setPassword(w.phone, w.id, "newest");
    const k = await w.rotate(w.laptop);
    await k.take(w.phone);
    await w.phone.sync();
    expect(w.phone.refused()).toMatchObject([{ name: "Bank", canSave: true }]);
    w.phone.lock();
    await k.only(w.phone);
    expect(w.phone.refused()).toMatchObject([{ name: "Bank", canSave: true }]);
    await w.phone.saveRefused(w.id);
    await w.phone.sync();
    await k.take(w.laptop);
    await settle(w.laptop);
    expect(passwords(w.laptop)).toContain("newest");
  });
});

describe.each(["mine", "team"] as const)("junk under the id of a conflict copy (finding 2, %s)", (kind) => {
  it.each([false, true])("the newest password stays, once (junk there: %s)", async (planted) => {
    const w = await two(kind);
    await setPassword(w.laptop, w.id, "NEWEST");
    if (planted) w.junk(uuidv5(`${w.space}:${w.api.itemRows.get(w.id)!.payloadEnc}`, w.id));
    w.junk(w.id);
    await w.phone.sync();
    for (const p of ["a", "b", "c"]) await setPassword(w.phone, w.id, p);
    await settle(w.laptop, w.phone);
    expect(passwords(w.laptop)).toEqual(["NEWEST", "c"]);
    expect(passwords(w.phone)).toEqual(["NEWEST", "c"]);
    expect(w.laptop.status().warning?.message).toMatch(/conflict copy/);
    // Everything is fetched again: no second copy.
    w.laptop.pullAllNext();
    await settle(w.laptop, w.phone);
    expect(passwords(w.laptop)).toEqual(["NEWEST", "c"]);
  });

  it("the other way round, where the older device made the later save", async () => {
    const w = await two(kind);
    for (const p of ["p2", "p3", "p4"]) await setPassword(w.laptop, w.id, p);
    w.junk(w.id);
    await w.phone.sync();
    await setPassword(w.phone, w.id, "FROM THE PHONE");
    w.junk(uuidv5(`${w.space}:${w.api.itemRows.get(w.id)!.payloadEnc}`, w.id));
    await settle(w.laptop, w.phone);
    // Both devices had that save, so each may have made a copy of its own.
    const kept = passwords(w.phone);
    expect([...new Set(kept)]).toEqual(["FROM THE PHONE", "p4"]);
    expect(kept.length).toBeLessThanOrEqual(3);
    for (const v of [w.laptop, w.phone, w.laptop]) {
      v.pullAllNext();
      await settle(v);
    }
    expect(passwords(w.phone)).toEqual(kept);
  });
});

describe("what was there before a key change, put back (finding 8)", () => {
  it("a device that sees no difference with what it holds keeps it as a refused change", async () => {
    const w = await two("team");
    const before = { ...w.api.itemRows.get(w.id)! };
    const k = await w.rotate(w.laptop);
    w.put(w.id, before);
    await k.take(w.phone);
    await w.phone.sync();
    expect(w.phone.refused()).toMatchObject([{ name: "Bank", canSave: true }]);
    w.phone.lock();
    await k.only(w.phone);
    await w.phone.sync();
    expect(passwords(w.phone)).toEqual(["old"]);
    await w.phone.saveRefused(w.id);
    await w.phone.sync();
    await k.take(w.laptop);
    await settle(w.laptop);
    expect([passwords(w.laptop), w.laptop.undecryptable().itemIds]).toEqual([["old"], []]);
  });

  it.each(["changed the key", "didn't sync since"])("an older save put back doesn't take the place of the newer one on a device that %s", async (which) => {
    const w = await two("team");
    const before = { ...w.api.itemRows.get(w.id)! };
    await setPassword(w.laptop, w.id, "newest");
    await w.phone.sync();
    const k = await w.rotate(w.phone);
    const device = which === "changed the key" ? w.phone : w.laptop;
    await k.take(device);
    if (device === w.phone) await device.sync();
    w.put(w.id, before);
    await device.sync();
    expect(passwords(device)).toEqual(["newest"]);
    for (const r of device.refused()) await device.saveRefused(r.id);
    await settle(device);
    const other = device === w.phone ? w.laptop : w.phone;
    await k.take(other);
    await settle(other, device);
    expect([passwords(w.phone), passwords(w.laptop)]).toEqual([["newest"], ["newest"]]);
  });
});

describe.each(["mine", "team"] as const)("a repair that stopped (finding 9, %s)", (kind) => {
  it("no longer hides what another device saves later", async () => {
    const w = await two(kind);
    for (let n = 0; n < 4; n++) {
      w.junk(w.id);
      await w.laptop.sync();
    }
    expect(w.laptop.status().rejected).toBe(1);
    await w.phone.sync();
    await setPassword(w.phone, w.id, "NEW");
    await settle(w.laptop);
    expect(passwords(w.laptop)).toEqual(["NEW"]);
    expect(w.laptop.status()).toMatchObject({ rejected: 0, pending: 0 });
  });

  it("keeps waiting while the server has a save that wasn't built on it", async () => {
    const w = await two(kind);
    await setPassword(w.laptop, w.id, "newest");
    for (let n = 0; n < 4; n++) {
      w.junk(w.id);
      await w.laptop.sync();
    }
    await w.phone.sync();
    for (const p of ["a", "b", "c"]) await setPassword(w.phone, w.id, p);
    await settle(w.laptop, w.phone);
    expect(JSON.stringify(w.laptop.items().map((i) => i.payload.password))).toContain("newest");
  });
});

describe("a wrong key version right after a key change (finding 11)", () => {
  it.each([undefined, 7])("the newest password stays as a refused change (says %s)", async (said) => {
    const w = await two("team");
    await setPassword(w.phone, w.id, "new");
    const k = await w.rotate(w.laptop);
    await k.take(w.phone);
    const real = w.api.teamSync.bind(w.api);
    w.api.teamSync = async (...a) => {
      const r = { ...(await real(...a)) } as { keyVersion?: number };
      if (said === undefined) delete r.keyVersion;
      else r.keyVersion = said;
      return r as never;
    };
    await w.phone.sync();
    w.api.teamSync = real;
    await settle(w.phone);
    expect(passwords(w.phone)).toEqual(["new"]);
    expect(w.phone.refused()).toMatchObject([{ name: "Bank", canSave: true }]);
  });
});

describe("conflict copies of one item, over and over (finding 12)", () => {
  it("stop going to the server after a few in an hour; later ones wait for the user", async () => {
    const w = await two("team");
    let seq = 100;
    const overwrite = async (password: string) => {
      const { wrappedItemKey, payloadEnc } = await encryptTeamItem(w.key, ref(1), w.id, { ...bank(password), editSeq: ++seq });
      w.put(w.id, { wrappedItemKey, payloadEnc });
      await w.phone.sync();
      await w.phone.sync();
    };
    for (let n = 0; n < 8; n++) await overwrite(`theirs ${n}`);
    expect(w.api.itemRows.size).toBe(1 + 3);
    // Nothing is lost: those are here, to be saved or discarded.
    expect(passwords(w.phone)).toHaveLength(1 + 8);
    expect(w.phone.status().rejected).toBe(5);
    expect(w.phone.refused()[0]!.message).toMatch(/copies/);
    await w.phone.saveRefused(w.phone.refused()[0]!.id);
    await w.phone.sync();
    expect(w.api.itemRows.size).toBe(1 + 4);
    w.now.t += HOUR;
    await overwrite("an hour later");
    expect(w.api.itemRows.size).toBe(1 + 5);
  });
});

describe.each(["mine", "team"] as const)("Discard on a good copy that waited after junk (finding 15, %s)", (kind) => {
  it("shows what the server has", async () => {
    const w = await two(kind);
    for (let n = 0; n < 4; n++) {
      w.junk(w.id);
      await w.laptop.sync();
    }
    await w.laptop.discardRejected(w.id);
    expect(passwords(w.laptop)).toEqual([]);
    await w.laptop.sync();
    expect([passwords(w.laptop), w.laptop.undecryptable().itemIds, w.laptop.status().rejected]).toEqual([[], [w.id], 0]);
  });
});

describe("a row that says it comes from a newer app (finding 16)", () => {
  it("is told, and can go to the trash", async () => {
    const w = await two("team");
    // What a member can make with the team key: sealed right, in a form this app doesn't know.
    const itemKey = generateKey();
    w.put(w.id, {
      wrappedItemKey: await wrapKey(w.key, itemKey, utf8(`team-item-key:${TEAM}:1:${w.id}`)),
      payloadEnc: await encrypt(itemKey, utf8(JSON.stringify({ v: 2 })), utf8(`item:${w.id}`)),
    });
    await w.phone.sync();
    expect(w.phone.unsupported()).toEqual([{ id: w.id, reason: "unsupported_payload", deletedAt: null }]);
    expect(w.phone.status().warning?.message).toMatch(/"Bank".*newer version of the app/);
    await w.phone.deleteItem(w.id);
    await w.phone.sync();
    expect(w.api.itemRows.get(w.id)!.deletedAt).not.toBeNull();
  });
});

describe("a cache from before the app kept items the server calls moved (finding 17)", () => {
  async function old(movedTo?: VaultOptions["movedTo"]) {
    const w = world("mine");
    const storage = new MemoryStorage();
    const v = await w.open(storage);
    const id = await v.saveItem(null, bank("only here"), null);
    const trashed = await v.saveItem(null, bank("trashed"), null);
    await v.deleteItem(trashed);
    await v.sync();
    v.close();
    await v.idle();
    const { knowsMoved: _, ...cache } = (await storage.load(A, "personal"))!;
    await storage.save(A, "personal", cache);
    // Moved away by a thief, with a note the old app didn't act on.
    w.api.purge(id);
    w.api.purge(trashed);
    return { ...w, id, storage, v: await w.open(storage, movedTo ? { movedTo } : {}) };
  }

  it("an item that is gone is asked about, once; one from the trash isn't", async () => {
    const w = await old();
    await w.v.sync();
    expect(w.v.refused()).toMatchObject([{ id: w.id, name: "Bank", canSave: true }]);
    expect(passwords(w.v)).toEqual(["only here"]);
    await w.v.discardRejected(w.id);
    w.v.pullAllNext();
    await settle(w.v);
    expect([w.v.items().length, w.v.status().rejected]).toEqual([0, 0]);
  });

  it("not one that a team of the user has", async () => {
    const w = await old(async (items) => new Map(items.map((i) => [i.id, true])));
    await w.v.sync();
    expect([w.v.items().length, w.v.status().rejected]).toEqual([0, 0]);
  });

  it("later ones that are deleted elsewhere go as before", async () => {
    const w = await old();
    await w.v.sync();
    const id = await w.v.saveItem(null, bank("later"), null);
    await w.v.sync();
    w.api.purge(id);
    w.v.pullAllNext();
    await w.v.sync();
    expect(w.v.items().some((i) => i.id === id)).toBe(false);
  });
});

describe.each(["mine", "team"] as const)("an item whose trash was emptied elsewhere, on a server that remembers its id (finding 13, %s)", (kind) => {
  it("an edit made here goes on under a new id, with its own name", async () => {
    const w = await two(kind);
    w.api.remembersPurged = true;
    const i = w.laptop.items()[0]!;
    await w.laptop.saveItem(w.id, { ...i.payload, password: "edited" }, null);
    w.api.purge(w.id);
    await settle(w.laptop);
    expect(w.laptop.items().map((x) => [x.id === w.id, x.payload.name, x.payload.password])).toEqual([[false, "Bank", "edited"]]);
    expect(w.laptop.status()).toMatchObject({ pending: 0, rejected: 0 });
  });

  it("so does one that is taken out of the trash here", async () => {
    const w = await two(kind);
    await w.laptop.deleteItem(w.id);
    await settle(w.laptop);
    w.api.remembersPurged = true;
    await w.laptop.restoreItem(w.id);
    w.api.purge(w.id);
    await settle(w.laptop);
    expect(w.laptop.items().map((x) => [x.id === w.id, x.payload.password, x.deletedAt])).toEqual([[false, "old", null]]);
    expect(w.laptop.status()).toMatchObject({ pending: 0, rejected: 0 });
  });
});
