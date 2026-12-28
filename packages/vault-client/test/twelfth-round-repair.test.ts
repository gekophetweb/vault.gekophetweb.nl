import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import { createTeamKey, generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, Vault, personalCrypto, spaceApi, teamCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security audit 2026-12-27, twelfth round, findings 8, 10 and 11: the repair of junk stops, and what is kept after it can be
// found and saved again, in the trash too.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const TEAM = "0190a0a0-0000-7000-8000-0000000000e5";
const JUNK = `v1.${"A".repeat(16)}.${"A".repeat(40)}`;
const MINUTE = 60_000;
const good = (name: string) => newItemPayload({ name, password: "good", notes: "n".repeat(3000) });

async function world(kind: "mine" | "team", names = ["Bank", "Mail", "Shop"]) {
  const api = new FakeApi();
  if (kind === "team") api.teamId = TEAM;
  const key = kind === "team" ? createTeamKey() : generateKey();
  const now = { t: Date.parse("2026-12-27T10:00:00Z") };
  const open = async (storage = new MemoryStorage()) =>
    Vault.open({
      api: spaceApi(api as never, api.teamId),
      storage,
      userId: A,
      spaceId: api.teamId ?? "personal",
      crypto: kind === "team" ? teamCrypto(key, { teamId: TEAM, keyVersion: 1 }) : personalCrypto(key),
      now: () => new Date(now.t),
    });
  const v = await open();
  for (const name of names) await v.saveItem(null, good(name), null);
  await v.sync();
  const junk = (trash: boolean) => {
    for (const i of [...api.itemRows.values()]) api.itemRows.set(i.id, { ...i, wrappedItemKey: JUNK, payloadEnc: JUNK, revision: ++api.revision, deletedAt: trash ? new Date(now.t).toISOString() : null });
  };
  const size = () => [...api.itemRows.values()].reduce((n, i) => n + i.payloadEnc.length + i.wrappedItemKey.length, 0);
  const left = () => [...api.itemRows.values()].filter((i) => i.payloadEnc === JUNK).length;
  const puts = () => api.calls.filter((c) => /putItem/.test(c)).length;
  const fresh = async () => {
    const f = await open();
    await f.sync();
    return f.items().map((i) => `${i.payload.name} ${i.payload.password} ${i.deletedAt ? "trash" : "live"}`).sort();
  };
  return { api, key, now, v, junk, size, left, puts, fresh };
}

describe.each(["mine", "team"] as const)("junk in a full vault (finding 10, %s)", (kind) => {
  it.each([false, true])("is tried once; the good copies wait for the user, and nothing goes on for ever (trashed: %s)", async (trashed) => {
    const w = await world(kind);
    w.junk(trashed);
    w.api.quotaChars = w.size() + 1000;
    await w.v.sync();
    const [revision, puts] = [w.api.revision, w.puts()];
    expect(w.v.status().rejected).toBe(3);
    for (let n = 0; n < 4; n++) await w.v.sync();
    expect([w.v.status().rejected, w.v.status().pending, w.api.revision, w.puts()]).toEqual([3, 0, revision, puts]);
    expect(w.v.items().map((i) => i.payload.password)).toEqual(["good", "good", "good"]);

    // There is room again: "Save again" puts them back, where they were.
    w.api.quotaChars = Number.POSITIVE_INFINITY;
    for (const r of w.v.refused()) await w.v.saveRefused(r.id);
    await w.v.sync();
    expect([w.left(), w.v.status().rejected, w.v.status().pending]).toEqual([0, 0, 0]);
    expect(await w.fresh()).toEqual(["Bank", "Mail", "Shop"].map((n) => `${n} good ${trashed ? "trash" : "live"}`));
  });
});

describe.each(["mine", "team"] as const)("junk over the same items again and again (finding 11, %s)", (kind) => {
  it("is repaired three times an hour, then the good copies wait for the user", async () => {
    const w = await world(kind);
    const before = w.puts();
    for (let n = 0; n < 10; n++) {
      w.junk(false);
      w.now.t += MINUTE;
      await w.v.sync();
      if (n < 3) expect(w.left()).toBe(0);
    }
    expect(w.puts() - before).toBe(9);
    expect(w.v.status()).toMatchObject({ pending: 0, rejected: 3 });
    expect(w.v.items().map((i) => i.payload.password)).toEqual(["good", "good", "good"]);
    expect(w.v.refused()[0]!.message).toMatch(/keeps replacing/);
    for (const r of w.v.refused()) await w.v.saveRefused(r.id);
    await w.v.sync();
    expect(w.left()).toBe(0);
    // The user's own save counts for nothing, and an hour later the device repairs by itself again.
    w.now.t += 60 * MINUTE;
    w.junk(false);
    await w.v.sync();
    expect([w.left(), w.v.status().rejected]).toEqual([0, 0]);
  });

  it("in the trash, where a repair takes three writes, it stops after two", async () => {
    const w = await world(kind, ["Bank"]);
    for (let n = 0; n < 5; n++) {
      w.junk(true);
      w.now.t += MINUTE;
      await w.v.sync();
    }
    expect(w.api.calls.filter((c) => c.startsWith("restoreItem"))).toHaveLength(2);
    expect(w.v.status()).toMatchObject({ pending: 0, rejected: 1 });
    await w.v.saveRefused(w.v.refused()[0]!.id);
    await w.v.sync();
    expect(await w.fresh()).toEqual(["Bank good trash"]);
  });
});

describe.each(["mine", "team"] as const)("another device with an older good copy puts that over the junk, after the repair stopped here (%s)", (kind) => {
  it.each([false, true])("the newest copy goes over it, and doesn't wait for the user any more (trashed: %s)", async (trashed) => {
    const w = await world(kind, ["Bank"]);
    const old = [...w.api.itemRows.values()][0]!;
    await w.v.saveItem(old.id, { ...good("Bank"), password: "newest" }, null);
    await w.v.sync();
    for (let n = 0; n < 5; n++) {
      w.junk(trashed);
      await w.v.sync();
    }
    expect(w.v.status()).toMatchObject({ pending: 0, rejected: 1 });
    w.api.itemRows.set(old.id, { ...old, revision: ++w.api.revision, deletedAt: trashed ? new Date(w.now.t).toISOString() : null });
    await w.v.sync();
    expect(w.v.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(await w.fresh()).toEqual([`Bank newest ${trashed ? "trash" : "live"}`]);
  });

  it("that is limited too, and it is asked about once", async () => {
    const w = await world(kind, ["Bank"]);
    const old = [...w.api.itemRows.values()][0]!;
    await w.v.saveItem(old.id, { ...good("Bank"), password: "newest" }, null);
    await w.v.sync();
    const before = w.puts();
    for (let n = 0; n < 15; n++) {
      w.api.itemRows.set(old.id, { ...old, revision: ++w.api.revision });
      await w.v.sync();
    }
    expect(w.puts() - before).toBe(10);
    expect(w.v.status()).toMatchObject({ pending: 0, rejected: 1 });
    expect(w.v.items()[0]!.payload.password).toBe("newest");
  });
});

describe("the list of refused changes (finding 8)", () => {
  it("names each item once, says when it is in the trash, and what can be saved again", async () => {
    const w = await world("mine", ["Bank", "Mail"]);
    w.api.quotaChars = 0;
    const [bank, mail] = ["Bank", "Mail"].map((n) => w.v.items().find((i) => i.payload.name === n)!.id) as [string, string];
    await w.v.saveItem(bank, { ...good("Bank"), password: "new" }, null);
    await w.v.saveItem(mail, { ...good("Mail"), password: "new" }, null);
    await w.v.sync();
    await w.v.deleteItem(mail);
    await w.v.sync();
    const row = (id: string) => w.v.refused().find((r) => r.id === id);
    expect(w.v.refused()).toHaveLength(2);
    expect(row(bank)).toMatchObject({ kind: "item", name: "Bank", trashed: false, canSave: true });
    expect(row(mail)).toMatchObject({ kind: "item", name: "Mail", trashed: true, canSave: true });
    expect(row(mail)!.message).toMatch(/quota/);
    w.api.quotaChars = Number.POSITIVE_INFINITY;
    for (const id of [bank, mail]) await w.v.saveRefused(id);
    await w.v.sync();
    expect(await w.fresh()).toEqual(["Bank new live", "Mail new trash"]);
  });

  it("a folder is saved again too, and an id without a refused change says so", async () => {
    const w = await world("mine", []);
    const f = await w.v.saveFolder(null, "Work", null);
    const real = w.api.putFolder.bind(w.api);
    w.api.putFolder = async () => {
      throw new ApiError("validation", "Folder limit reached", 400, {}, true);
    };
    await w.v.sync();
    w.api.putFolder = real;
    expect(w.v.refused()).toMatchObject([{ id: f, kind: "folder", name: "Work", trashed: false, canSave: true }]);
    await w.v.saveRefused(f);
    await w.v.sync();
    expect(w.api.folderRows.get(f)).toBeTruthy();
    await expect(w.v.saveRefused(f)).rejects.toMatchObject({ code: "not_found" });
  });

  it("only what was refused goes with a discard: the item is as the server has it", async () => {
    const w = await world("mine", ["Bank"]);
    w.api.quotaChars = 0;
    const id = w.v.items()[0]!.id;
    await w.v.saveItem(id, { ...good("Bank"), password: "new" }, null);
    await w.v.sync();
    await w.v.discardRejected(id);
    expect(w.v.refused()).toEqual([]);
    expect(w.v.items()[0]!.payload.password).toBe("good");
  });
});

describe.each([false, true])("a team key change after the repair stopped (trashed: %s)", (trashed) => {
  it("the good copy still waits, and is saved again under the new key", async () => {
    const w = await world("team", ["Bank"]);
    const id = w.v.items()[0]!.id;
    for (let n = 0; n < 5; n++) {
      w.junk(trashed);
      await w.v.sync();
    }
    expect(w.v.status()).toMatchObject({ pending: 0, rejected: 1 });
    // What couldn't be opened goes along with the key change as it is.
    const next = createTeamKey();
    w.api.rotate(2, { items: [{ id, wrappedItemKey: JUNK, payloadEnc: JUNK }] });
    await w.v.unlock(teamCrypto(next, { teamId: TEAM, keyVersion: 2 }), { previous: [teamCrypto(w.key, { teamId: TEAM, keyVersion: 1 })] });
    await w.v.sync();
    expect(w.v.refused()).toMatchObject([{ id, name: "Bank", trashed, canSave: true }]);
    await w.v.saveRefused(id);
    await w.v.sync();
    expect(w.v.status()).toMatchObject({ pending: 0, rejected: 0 });
    const other = await Vault.open({ api: spaceApi(w.api as never, TEAM), storage: new MemoryStorage(), userId: A, spaceId: TEAM, crypto: teamCrypto(next, { teamId: TEAM, keyVersion: 2 }) });
    await other.sync();
    expect(other.items().map((i) => [i.payload.password, i.deletedAt !== null])).toEqual([["good", trashed]]);
  });
});
