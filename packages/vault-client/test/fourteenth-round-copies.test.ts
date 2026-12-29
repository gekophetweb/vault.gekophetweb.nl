import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import { createTeamKey, encrypt, generateKey, newItemPayload, utf8, wrapKey } from "@vault/core";
import { MemoryStorage, Vault, VaultAccount, moveCacheToNewKey, personalCrypto, spaceApi, teamCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";
import { A, world } from "./team-world.js";

// Security audit 2026-12-28, fourteenth round: good copies that went without a word (findings 3, 7 and 8).
const JUNK = `v1.${"A".repeat(16)}.${"A".repeat(40)}`;
const login = (name: string, password = "pw-" + name) => newItemPayload({ name, password });

/**
 * A laptop holds two items of a team (or an extra vault). While it is off, someone with a session saves junk over them, and
 * the user re-encrypts the vault on another device. The laptop then signs in under the new account key. `offline`: the
 * team's pull gets no answer.
 */
async function rekeyed(kind: "team" | "vault") {
  const w = await world([A], []);
  const id = kind === "team" ? w.id : await w.a.createVault("Private");
  await w.a.sync();
  const net = { offline: false };
  const storage = new MemoryStorage();
  const open = () => {
    const api = w.server.client(A);
    const teamSync: typeof api.teamSync = (...args) => (net.offline ? Promise.reject(new TypeError("fetch failed")) : api.teamSync(...args));
    return VaultAccount.open({
      signedRosters: true, rotateSignKey: true, api: { ...api, teamSync }, storage, userId: A, accountKey: w.keys[A]!.slice(),
      accountKeyVersion: w.server.user(A).accountKeyVersion, userKeys: w.server.user(A).keys ?? null,
    });
  };
  let laptop = await open();
  await laptop.sync();
  for (const n of ["Bank", "Mail"]) await laptop.team(id)!.vault.saveItem(null, login(n), null);
  await laptop.sync();
  laptop.close();
  await laptop.written();
  const space = w.server.team(id).space;
  for (const [i, row] of space.itemRows) space.itemRows.set(i, { ...row, wrappedItemKey: JUNK, payloadEnc: JUNK, revision: ++space.revision });
  await w.changeKey(A);
  await w.acct[A]!.sync();
  expect(space.keyVersion).toBe(2);
  laptop = await open();
  const shown = () => laptop.team(id)!.vault.items().map((i) => i.payload.password).sort();
  const refused = () => laptop.team(id)!.vault.refused().map((r) => r.name).sort();
  const lockOrRestart = async (what: "lock" | "restart") => {
    if (what === "lock") {
      laptop.lock();
      await laptop.unlock(w.keys[A]!.slice(), w.server.user(A).keys ?? null);
    } else {
      laptop.close();
      await laptop.written();
      laptop = await open();
    }
  };
  return { net, shown, refused, lockOrRestart, sync: () => laptop.sync() };
}

describe.each(["team", "vault"] as const)("the last good copies in a %s after an account-key change (finding 3)", (kind) => {
  it("come back as refused changes when the pull is answered", async () => {
    const d = await rekeyed(kind);
    for (let n = 0; n < 3; n++) await d.sync();
    expect([d.shown(), d.refused()]).toEqual([["pw-Bank", "pw-Mail"], ["Bank", "Mail"]]);
  });

  it.each(["lock", "restart"] as const)("and when the first pull fails, followed by a %s", async (what) => {
    const d = await rekeyed(kind);
    d.net.offline = true;
    await d.sync();
    expect(d.shown()).toEqual(["pw-Bank", "pw-Mail"]);
    await d.lockOrRestart(what);
    expect(d.shown()).toEqual(["pw-Bank", "pw-Mail"]);
    d.net.offline = false;
    for (let n = 0; n < 3; n++) await d.sync();
    expect([d.shown(), d.refused()]).toEqual([["pw-Bank", "pw-Mail"], ["Bank", "Mail"]]);
  });
});

const TEAM = "0190a0a0-0000-7000-8000-0000000000e5";
const passwords = (v: Vault) => v.items().filter((i) => !i.deletedAt).map((i) => i.payload.password);

/** One device with an item "Bank", and a key change made on another one, which had whatever the server had by then. */
async function oneItem(kind: "mine" | "team") {
  const api = new FakeApi();
  if (kind === "team") api.teamId = TEAM;
  api.remembersPurged = true;
  const [k1, k2] = kind === "team" ? [createTeamKey(), createTeamKey()] : [generateKey(), generateKey()];
  const ref = (keyVersion: number) => ({ teamId: TEAM, keyVersion });
  const storage = new MemoryStorage();
  /** Requests of this device that are answered with "too many requests" first, by name. */
  const busy: Partial<Record<"restoreItem" | "deleteItem", number>> = {};
  const own = new Proxy(api, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        const n = busy[p as "restoreItem"] ?? 0;
        if (n === 0) return (v as (...a: unknown[]) => unknown).apply(t, args);
        busy[p as "restoreItem"] = n - 1;
        return Promise.reject(new ApiError("rate_limited", "Too many requests", 429, { code: "rate_limited", message: "Too many requests" }, true));
      };
    },
  });
  const open = (key: Uint8Array, v: number) =>
    Vault.open({ api: spaceApi(own as never, api.teamId), storage, userId: A, spaceId: api.teamId ?? "personal", crypto: kind === "team" ? teamCrypto(key, ref(v)) : personalCrypto(key) });
  const s = { v: await open(k1, 1) };
  const id = await s.v.saveItem(null, login("Bank", "good"), null);
  await s.v.sync();
  const put = (row: { wrappedItemKey: string; payloadEnc: string }) => api.itemRows.set(id, { ...api.itemRows.get(id)!, ...row, revision: ++api.revision });
  const newerApp = async (key: Uint8Array, v: number) => {
    const itemKey = generateKey();
    const aad = kind === "team" ? `team-item-key:${TEAM}:${v}:${id}` : `item-key:${id}`;
    return { wrappedItemKey: await wrapKey(key, itemKey, utf8(aad)), payloadEnc: await encrypt(itemKey, utf8(JSON.stringify({ v: 2 })), utf8(`item:${id}`)) };
  };
  /** The key changes elsewhere, with `row` as the item from then on, and this device follows. */
  const changeKey = async (row: { wrappedItemKey: string; payloadEnc: string }) => {
    if (kind === "team") {
      api.rotate(2, { items: [{ id, ...row }] });
      await s.v.unlock(teamCrypto(k2, ref(2)), { previous: [teamCrypto(k1, ref(1))] });
      return;
    }
    s.v.close();
    await s.v.idle();
    put(row);
    api.purgedRevision = api.revision;
    await moveCacheToNewKey(storage, A, k1, k2);
    s.v = await open(k2, 2);
  };
  return { api, s, id, k1, k2, busy, put, newerApp, changeKey };
}

describe.each(["mine", "team"] as const)("a row from a newer app that came with a key change (finding 7, %s)", (kind) => {
  it("is told, by the name of what it took the place of", async () => {
    const w = await oneItem(kind);
    await w.changeKey(await w.newerApp(w.k2, 2));
    await w.s.v.sync();
    expect(w.s.v.unsupported()).toMatchObject([{ id: w.id, reason: "unsupported_payload" }]);
    expect(w.s.v.status().warning?.message).toMatch(/"Bank".*newer version of the app/);
    expect(w.s.v.refused()).toEqual([]);
  });

  it("isn't when this device couldn't read the item before either", async () => {
    const w = await oneItem(kind);
    w.put(await w.newerApp(w.k1, 1));
    await w.s.v.sync();
    w.s.v.lock();
    await w.s.v.unlock(kind === "team" ? teamCrypto(w.k1, { teamId: TEAM, keyVersion: 1 }) : personalCrypto(w.k1));
    await w.changeKey(await w.newerApp(w.k2, 2));
    await w.s.v.sync();
    expect(w.s.v.status().warning).toBeNull();
  });
});

describe.each(["mine", "team"] as const)("a good copy that waits for a check after a key change (finding 8, %s)", (kind) => {
  const row = { wrappedItemKey: JUNK, payloadEnc: JUNK };

  it.each([0, 1, 2])("is kept while a restore of the item can't be sent yet (refused %s times)", async (times) => {
    const w = await oneItem(kind);
    await w.s.v.deleteItem(w.id);
    for (let n = 0; n < 2; n++) await w.s.v.sync();
    await w.s.v.restoreItem(w.id); // offline from here
    await spaceApi(w.api as never, w.api.teamId).restoreItem(w.id);
    w.busy.restoreItem = times;
    await w.changeKey(row);
    for (let n = 0; n < 5; n++) await w.s.v.sync();
    expect(passwords(w.s.v)).toEqual(["good"]);
    expect(w.s.v.refused()).toMatchObject([{ name: "Bank", canSave: true }]);
    expect(w.s.v.status().pending).toBe(0);
  });

  it("is kept while the item can't be put in the trash yet", async () => {
    const w = await oneItem(kind);
    await w.s.v.deleteItem(w.id); // offline from here
    w.busy.deleteItem = 1;
    await w.changeKey(row);
    for (let n = 0; n < 5; n++) await w.s.v.sync();
    expect(w.s.v.items().map((i) => [i.payload.password, i.deletedAt !== null])).toEqual([["good", true]]);
  });

  it("doesn't take the place of what the user saved since", async () => {
    const w = await oneItem(kind);
    await w.s.v.saveItem(w.id, login("Bank", "mine"), null); // offline from here
    await w.changeKey(row);
    for (let n = 0; n < 5; n++) await w.s.v.sync();
    expect(passwords(w.s.v)).toContain("mine");
  });
});

