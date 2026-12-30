import { describe, expect, it } from "vitest";
import { ApiError } from "@vault/api-client";
import { createTeamKey, generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, Vault, moveCacheToNewKey, personalCrypto, spaceApi, teamCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";
import { A } from "./team-world.js";

// Security audit 2026-12-29, fifteenth round: saves that went without a word (findings 1, 6 and 7).
const JUNK = `v1.${"A".repeat(16)}.${"A".repeat(40)}`;
const junk = { wrappedItemKey: JUNK, payloadEnc: JUNK };
const TEAM = "0190a0a0-0000-7000-8000-0000000000e5";
const login = (password: string, extra = {}) => newItemPayload({ name: "Bank", password, ...extra });

/** A laptop with an item "Bank", other devices of the same user, and someone who can only write what can't be opened. */
async function laptop(kind: "mine" | "team") {
  const api = new FakeApi();
  if (kind === "team") api.teamId = TEAM;
  api.remembersPurged = true;
  const keys = Array.from({ length: 4 }, () => (kind === "team" ? createTeamKey() : generateKey()));
  let at = 1;
  const crypto = (v: number) => (kind === "team" ? teamCrypto(keys[v - 1]!, { teamId: TEAM, keyVersion: v }) : personalCrypto(keys[v - 1]!));
  /** Saves of this laptop that are answered with "too many requests" first. */
  const net = { busySaves: 0, onSync: null as null | (() => void) };
  const own = new Proxy(api, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r) as unknown;
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        if (p === "putItem" && net.busySaves > 0) {
          net.busySaves--;
          throw new ApiError("rate_limited", "Too many requests", 429, { code: "rate_limited", message: "Too many requests" }, true);
        }
        const out = await (v as (...a: unknown[]) => Promise<unknown>).apply(t, args);
        if (p === "sync" || p === "teamSync") {
          net.onSync?.();
          net.onSync = null;
        }
        return out;
      };
    },
  });
  const openOn = (a: FakeApi, storage: MemoryStorage) => Vault.open({ api: spaceApi(a as never, api.teamId), storage, userId: A, spaceId: api.teamId ?? "personal", crypto: crypto(at) });
  const storage = new MemoryStorage();
  const s = { v: await openOn(own, storage) };
  const sync = async (n = 1) => { for (; n > 0; n--) await s.v.sync(); };
  const id = await s.v.saveItem(null, login("P0"), null);
  await sync();
  const junkOver = () => api.itemRows.set(id, { ...api.itemRows.get(id)!, ...junk, revision: ++api.revision });
  /** The vault takes `more` characters more than are in it now. */
  const room = (more: number) => { api.quotaChars = [...api.itemRows.values()].reduce((n, r) => n + r.payloadEnc.length + r.wrappedItemKey.length, more); };
  /** Another device of the user saves `password`, and is never used again. */
  const elsewhere = async (password: string) => {
    const phone = await openOn(api, new MemoryStorage());
    await phone.sync();
    await phone.saveItem(id, login(password), null);
    await phone.sync();
    phone.close();
  };
  const reopen = async () => {
    s.v.close();
    await s.v.idle();
    s.v = await openOn(own, storage);
  };
  /** The key changes on another device, which has nothing but what the server has, and this one follows. */
  const changeKey = async () => {
    const from = at++;
    if (kind === "team") {
      api.rotate(at, { items: [{ id, ...junk }] });
      return s.v.unlock(crypto(at), { previous: Array.from({ length: at - 1 }, (_, n) => crypto(at - 1 - n)) });
    }
    junkOver();
    api.purgedRevision = api.revision;
    s.v.close();
    await s.v.idle();
    await moveCacheToNewKey(storage, A, keys[from - 1]!, keys[at - 1]!);
    s.v = await openOn(own, storage);
  };
  const shown = () => s.v.items().filter((i) => !i.deletedAt).map((i) => i.payload.password).sort();
  /** Every password the user can still find, in an item or its history. */
  const findable = () => new Set(s.v.items().flatMap((i) => [i.payload.password, ...i.payload.passwordHistory.map((h) => h.password)]));
  /** What a device sees that never had anything. */
  const onServer = async () => {
    const fresh = await openOn(api, new MemoryStorage());
    await fresh.sync();
    return fresh.items().map((i) => i.payload.password).sort();
  };
  return { api, s, id, net, storage, crypto, sync, junkOver, room, elsewhere, reopen, changeKey, shown, findable, onServer };
}
type Laptop = Awaited<ReturnType<typeof laptop>>;

/** The user's new password doesn't fit, and then someone saves junk over the item and leaves no room for the old one. */
async function refusedThenJunk(w: Laptop, opts: { built?: boolean } = {}) {
  w.room(200);
  await w.s.v.saveItem(w.id, login("mine", { notes: "x".repeat(600) }), null);
  await w.sync();
  expect(w.s.v.refused()).toHaveLength(1);
  if (opts.built === false) {
    w.api.quotaChars = Number.POSITIVE_INFINITY;
    await w.elsewhere("theirs");
    await w.sync();
  }
  w.junkOver();
  w.room(100);
  await w.sync(2);
}

it("a refused change is listed with no more of its name than a screen draws (finding 4)", async () => {
  const w = await laptop("mine");
  w.room(200);
  await w.s.v.saveItem(w.id, login("mine", { name: "x".repeat(5_000) }), null);
  await w.sync();
  expect(w.s.v.refused().map((r) => r.name)).toEqual([`${"x".repeat(150)}…`]);
});

describe.each(["mine", "team"] as const)("a refused save of the user, and junk over the item (finding 1, %s)", (kind) => {
  it("stays the one that is shown", async () => {
    const w = await laptop(kind);
    await refusedThenJunk(w);
    expect(w.shown()).toEqual(["mine"]);
    expect(w.s.v.refused()).toMatchObject([{ id: w.id, name: "Bank", canSave: true }]);
    await w.reopen();
    await w.sync();
    expect(w.shown()).toEqual(["mine"]);
  });

  it("is what Save again saves", async () => {
    const w = await laptop(kind);
    await refusedThenJunk(w);
    w.api.quotaChars = Number.POSITIVE_INFINITY;
    await w.s.v.saveRefused(w.id);
    await w.sync(2);
    expect(await w.onServer()).toEqual(["mine"]);
    expect(w.s.v.refused()).toEqual([]);
  });

  it("is kept when Save again is refused as well", async () => {
    const w = await laptop(kind);
    await refusedThenJunk(w);
    await w.s.v.saveRefused(w.id);
    await w.sync(3);
    expect(w.shown()).toEqual(["mine"]);
    expect(w.s.v.refused()).toHaveLength(1);
  });

  it("goes with Discard, and the good copy under it stays until the server takes it", async () => {
    const w = await laptop(kind);
    await refusedThenJunk(w);
    await w.s.v.discardRejected(w.id);
    expect(w.shown()).toEqual(["P0"]);
    // Told, so a sign-out asks first.
    expect(w.s.v.status().rejected + w.s.v.status().pending).toBeGreaterThan(0);
    await w.sync(2);
    expect(w.shown()).toEqual(["P0"]);
    w.api.quotaChars = Number.POSITIVE_INFINITY;
    if (w.s.v.refused().length > 0) await w.s.v.saveRefused(w.id);
    await w.sync(2);
    expect(await w.onServer()).toEqual(["P0"]);
  });

  it.each(["save again", "discard"] as const)("doesn't take a later save of another device with it (%s)", async (then) => {
    const w = await laptop(kind);
    await refusedThenJunk(w, { built: false });
    expect(w.shown()).toContain("mine");
    w.api.quotaChars = Number.POSITIVE_INFINITY;
    if (then === "save again") await w.s.v.saveRefused(w.id);
    else await w.s.v.discardRejected(w.id);
    for (let n = 0; n < 3; n++) await w.sync();
    for (const r of w.s.v.refused()) await w.s.v.saveRefused(r.id);
    await w.sync(2);
    expect(await w.onServer()).toEqual(then === "save again" ? ["mine", "theirs"] : ["theirs"]);
  });

  it("stays the one that is shown after the server was restored from a backup", async () => {
    const w = await laptop(kind);
    const old = w.api.backup();
    await w.elsewhere("later");
    await w.sync();
    w.room(200);
    await w.s.v.saveItem(w.id, login("mine", { notes: "x".repeat(600) }), null);
    await w.sync();
    w.api.restore(old);
    w.api.quotaChars = 0;
    await w.sync(3);
    expect(w.shown()).toEqual(["mine"]);
    w.api.quotaChars = Number.POSITIVE_INFINITY;
    await w.s.v.saveRefused(w.id);
    await w.sync(2);
    expect(await w.onServer()).toEqual(["mine"]);
  });
});

describe.each(["mine", "team"] as const)("an edit that waits, over a later save of another device (finding 6, %s)", (kind) => {
  /** P1 is made on P0 and can't be sent yet; the laptop then gets P2 of another device. */
  async function waiting() {
    const w = await laptop(kind);
    await w.s.v.saveItem(w.id, login("P1"), null);
    await w.elsewhere("P2");
    w.net.busySaves = 1;
    await w.sync();
    expect(w.s.v.pendingWrites()).toHaveLength(1);
    return w;
  }

  it("both stay without junk (control)", async () => {
    const w = await waiting();
    await w.sync(3);
    expect(await w.onServer()).toEqual(["P1", "P2"]);
  });

  it("both stay when someone saves junk over the item", async () => {
    const w = await waiting();
    w.junkOver();
    await w.sync(4);
    expect(await w.onServer()).toEqual(["P1", "P2"]);
  });

  it.each([1, 2])("both stay when the server is restored from a backup (the edit goes out at try %s)", async (tries) => {
    const w = await laptop(kind);
    const old = w.api.backup();
    await w.s.v.saveItem(w.id, login("P1"), null);
    await w.elsewhere("P2");
    w.net.busySaves = tries;
    await w.sync();
    w.api.restore(old);
    await w.sync(4);
    expect(await w.onServer()).toEqual(["P1", "P2"]);
  });

  it("both can be found after junk and a key change", async () => {
    const w = await waiting();
    await w.changeKey();
    await w.sync(4);
    expect([...w.findable()]).toEqual(expect.arrayContaining(["P1", "P2"]));
  });

  it("nothing is copied when the edit was made on what this device holds", async () => {
    const w = await laptop(kind);
    await w.elsewhere("P2");
    await w.sync();
    await w.s.v.saveItem(w.id, login("P3"), null);
    w.net.busySaves = 1;
    w.junkOver();
    await w.sync(4);
    expect(await w.onServer()).toEqual(["P3"]);
  });
});

describe("a good copy that waits for a check, and a second change of the account key (finding 7)", () => {
  /** The vault locks while the first sync after a key change runs, so the good copy can't be compared yet. */
  async function lockedDuringSync() {
    const w = await laptop("mine");
    await w.changeKey();
    w.net.onSync = () => w.s.v.lock();
    await w.sync();
    const cache = (await w.storage.load(A, "personal"))!;
    expect([cache.former?.length, cache.items.length]).toEqual([1, 1]);
    return w;
  }

  it.each([1, 2])("is still offered after %s change(s)", async (changes) => {
    const w = await lockedDuringSync();
    if (changes === 2) await w.changeKey();
    else await w.reopen();
    await w.sync(3);
    expect(w.shown()).toEqual(["P0"]);
    expect(w.s.v.refused()).toMatchObject([{ name: "Bank", canSave: true }]);
  });

  it("goes for a later save the server had by then", async () => {
    const w = await laptop("mine");
    const other = await Vault.open({ api: spaceApi(w.api as never, null), storage: new MemoryStorage(), userId: A, spaceId: "personal", crypto: w.crypto(1) });
    await other.sync();
    w.net.onSync = () => w.s.v.lock();
    await w.changeKey();
    // The other device had the good copy, and saved it again under the new key with a later password.
    const next = await Vault.open({ api: spaceApi(w.api as never, null), storage: new MemoryStorage(), userId: A, spaceId: "personal", crypto: w.crypto(2) });
    const later = { ...other.items()[0]!.payload, password: "P1", editSeq: 9, passwordHistory: [{ password: "P0", changedAt: "2026-12-29T00:00:00.000Z" }] };
    const enc = await w.crypto(2).encryptItem(w.id, newItemPayload(later));
    w.api.itemRows.set(w.id, { ...w.api.itemRows.get(w.id)!, ...enc, revision: ++w.api.revision });
    next.close();
    await w.sync();
    await w.changeKey();
    await w.sync(3);
    // Only junk on the server by now: what comes back is the later save.
    expect(w.shown()).toEqual(["P1"]);
  });
});
