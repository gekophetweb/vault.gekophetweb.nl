import { describe, expect, it } from "vitest";
import { createTeamKey, encryptTeamItem, generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, NEWER_KEY_COPY_MESSAGE, Vault, moveCacheToNewKey, personalCrypto, spaceApi, teamCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security audit 2026-12-27, twelfth round, findings 2 and 3: a device that missed the last changes puts its older copy over junk. That
// repair may not cost anybody a newer password, nor an edit made on the older copy.
const A = "0190a0a0-0000-7000-8000-0000000000a1";
const TEAM = "0190a0a0-0000-7000-8000-0000000000e5";
const ref = (keyVersion: number) => ({ teamId: TEAM, keyVersion });
const c = (n: number) => "A".repeat(n);
const JUNK = `v1.${c(16)}.${c(40)}`;
const passwords = (v: Vault) => v.items().map((i) => i.payload.password).sort();
const setPassword = async (v: Vault, id: string, password: string) => {
  const item = v.items().find((i) => i.id === id)!;
  await v.saveItem(id, { ...item.payload, password }, item.folderId);
  await v.sync();
};
const junk = (api: FakeApi, id: string) => api.itemRows.set(id, { ...api.itemRows.get(id)!, wrappedItemKey: JUNK, payloadEnc: JUNK, revision: ++api.revision });

describe("the key changes on a device that put an older copy over junk (finding 2)", () => {
  /** A laptop with password "old", a phone with "new" on top; junk, which the laptop puts right with "old". */
  async function repaired(kind: "mine" | "team") {
    const api = new FakeApi();
    if (kind === "team") api.teamId = TEAM;
    const key = kind === "team" ? createTeamKey() : generateKey();
    const storage = new MemoryStorage();
    const open = (store = new MemoryStorage()) =>
      Vault.open({ api: spaceApi(api as never, api.teamId), storage: store, userId: A, spaceId: api.teamId ?? "personal", crypto: kind === "team" ? teamCrypto(key, ref(1)) : personalCrypto(key) });
    const laptop = await open();
    const phone = await open(storage);
    const id = await laptop.saveItem(null, newItemPayload({ name: "Bank", password: "old" }), null);
    await laptop.sync();
    await phone.sync();
    await setPassword(phone, id, "new");
    junk(api, id);
    await laptop.sync();
    expect(passwords(laptop)).toEqual(["old"]);
    return { api, key, storage, laptop, phone, id };
  }

  it("a team: the newer copy waits for the user, and saving it puts it back for everybody", async () => {
    const { api, key, laptop, phone, id } = await repaired("team");
    const k2 = createTeamKey();
    const item = laptop.items()[0]!.payload;
    api.rotate(2, { items: [{ id, ...(await encryptTeamItem(k2, ref(2), id, item)) }] });
    const sent = () => api.calls.filter((x) => x.startsWith("putItem")).length;
    const before = sent();
    await phone.unlock(teamCrypto(k2, ref(2)), { previous: [teamCrypto(key, ref(1))] });
    await phone.sync();
    expect(phone.status().lastError?.message).toBe(NEWER_KEY_COPY_MESSAGE);
    await phone.sync();
    // Whoever was removed had the older key too: not sent for everyone without being asked.
    expect(sent()).toBe(before);
    expect(phone.rejected()).toMatchObject([{ id, op: "putItem", message: NEWER_KEY_COPY_MESSAGE }]);
    expect(passwords(phone)).toEqual(["new"]);
    await phone.saveItem(id, phone.items()[0]!.payload, null);
    await phone.sync();
    expect(phone.status()).toMatchObject({ pending: 0, rejected: 0, lastError: null });
    await laptop.unlock(teamCrypto(k2, ref(2)), { previous: [teamCrypto(key, ref(1))] });
    await laptop.sync();
    expect(passwords(laptop)).toEqual(["new"]);
  });

  it("My vault: likewise", async () => {
    const { api, key, storage, laptop, phone, id } = await repaired("mine");
    phone.close();
    await phone.idle();
    const k2 = generateKey();
    api.itemRows.set(id, { ...api.itemRows.get(id)!, ...(await personalCrypto(k2).encryptItem(id, laptop.items()[0]!.payload)), revision: ++api.revision });
    await moveCacheToNewKey(storage, A, key, k2);
    const after = await Vault.open({ api: spaceApi(api as never, null), storage, userId: A, spaceId: "personal", crypto: personalCrypto(k2) });
    await after.sync();
    expect(after.rejected()).toMatchObject([{ id, op: "putItem", message: NEWER_KEY_COPY_MESSAGE }]);
    expect(passwords(after)).toEqual(["new"]);
  });

  it("nor does it go for later edits made on that older copy", async () => {
    const { api, key, phone, laptop, id } = await repaired("team");
    for (const p of ["laptop 1", "laptop 2", "laptop 3"]) await setPassword(laptop, id, p);
    const k2 = createTeamKey();
    api.rotate(2, { items: [{ id, ...(await encryptTeamItem(k2, ref(2), id, laptop.items()[0]!.payload)) }] });
    await phone.unlock(teamCrypto(k2, ref(2)), { previous: [teamCrypto(key, ref(1))] });
    await phone.sync();
    expect(phone.rejected()).toMatchObject([{ id, message: NEWER_KEY_COPY_MESSAGE }]);
    expect(passwords(phone)).toEqual(["new"]);
  });

  it("a key change that kept the newest, or made a newer one, asks nothing", async () => {
    for (const change of [{}, { password: "newest", editSeq: 9, passwordHistory: [{ password: "new", changedAt: "2026-12-27T00:00:00.000Z" }] }]) {
      const { api, key, phone, id } = await repaired("team");
      await setPassword(phone, id, "new");
      const k2 = createTeamKey();
      api.rotate(2, { items: [{ id, ...(await encryptTeamItem(k2, ref(2), id, { ...phone.items()[0]!.payload, ...change })) }] });
      await phone.unlock(teamCrypto(k2, ref(2)), { previous: [teamCrypto(key, ref(1))] });
      await phone.sync();
      expect(phone.rejected()).toEqual([]);
      expect(passwords(phone)).toEqual([change.password ?? "new"]);
    }
  });
});

describe.each(["mine", "team"] as const)("an edit made on an older copy that was put over junk (finding 3, %s)", (kind) => {
  async function world() {
    const api = new FakeApi();
    if (kind === "team") api.teamId = TEAM;
    const key = kind === "team" ? createTeamKey() : generateKey();
    const open = () =>
      Vault.open({ api: spaceApi(api as never, api.teamId), storage: new MemoryStorage(), userId: A, spaceId: api.teamId ?? "personal", crypto: kind === "team" ? teamCrypto(key, ref(1)) : personalCrypto(key) });
    const [laptop, phone] = [await open(), await open()];
    const id = await laptop.saveItem(null, newItemPayload({ name: "Bank", password: "p1" }), null);
    await laptop.sync();
    await phone.sync();
    for (const p of ["p2", "p3", "p4"]) await setPassword(laptop, id, p);
    junk(api, id);
    await phone.sync();
    return { api, open, laptop, phone, id };
  }
  const settle = async (...vaults: Vault[]) => {
    for (let n = 0; n < 4; n++) for (const v of vaults) await v.sync();
  };

  it("stays as a conflict copy, once, on every device", async () => {
    const { api, open, laptop, phone, id } = await world();
    await setPassword(phone, id, "from the phone");
    await laptop.sync();
    expect(laptop.status().warning).toMatchObject({ message: expect.stringContaining("The other version is kept as a conflict copy") });
    const tablet = await open();
    await settle(laptop, phone, tablet);
    for (const v of [laptop, phone, tablet]) expect(passwords(v)).toEqual(["from the phone", "p4"]);
    expect(api.itemRows.size).toBe(2);
    expect(laptop.items().find((i) => i.id === id)!.payload.password).toBe("p4");
    expect(laptop.items().find((i) => i.id !== id)!.conflictOf).toBeTruthy();
  });

  it("also when the other device has an edit of its own waiting", async () => {
    const { laptop, phone, id } = await world();
    await setPassword(phone, id, "from the phone");
    const item = laptop.items()[0]!;
    await laptop.saveItem(id, { ...item.payload, password: "p5" }, null);
    await settle(laptop, phone);
    for (const v of [laptop, phone]) expect(passwords(v)).toEqual(["from the phone", "p5"]);
  });

  /** The laptop saved "p2"; the phone, which has "p1", puts that over junk. */
  async function behind() {
    const w = await world();
    const id = await w.laptop.saveItem(null, newItemPayload({ name: "Mail", password: "p1" }), null);
    await w.laptop.sync();
    await w.phone.sync();
    await setPassword(w.laptop, id, "p2");
    return { ...w, id, mail: (v: Vault) => v.items().filter((i) => i.payload.name.startsWith("Mail")).map((i) => i.payload.password).sort() };
  }

  it("the newest password stays too, when the edits on the older copy count past it", async () => {
    const { api, laptop, phone, id, mail } = await behind();
    junk(api, id);
    await phone.sync();
    for (const p of ["phone 1", "phone 2", "phone 3"]) await setPassword(phone, id, p);
    await settle(laptop, phone);
    for (const v of [laptop, phone]) expect(mail(v)).toEqual(["p2", "phone 3"]);
    expect(laptop.items().find((i) => i.id === id)!.payload.password).toBe("phone 3");
  });

  it.each([1, 3, 15])("control: %i ordinary changes made while a device was off make no copy", async (n) => {
    const { laptop, phone, id, mail } = await behind();
    await phone.sync();
    for (let i = 1; i <= n; i++) await setPassword(phone, id, `later ${i}`);
    await settle(laptop, phone);
    for (const v of [laptop, phone]) expect(mail(v)).toEqual([`later ${n}`]);
  });

  it("the older copy itself, whose password is in the history, makes no copy", async () => {
    const { api, laptop, phone } = await world();
    await settle(laptop, phone);
    for (const v of [laptop, phone]) expect(passwords(v)).toEqual(["p4"]);
    expect(api.itemRows.size).toBe(1);
  });

  it("and while the server can't be reached it isn't queued twice", async () => {
    const { api, laptop, phone, id } = await world();
    await setPassword(phone, id, "from the phone");
    api.writesFail = true;
    for (let n = 0; n < 3; n++) await laptop.sync();
    expect(laptop.items()).toHaveLength(2);
    api.writesFail = false;
    await settle(laptop, phone);
    expect(api.itemRows.size).toBe(2);
    expect(laptop.status()).toMatchObject({ pending: 0, rejected: 0 });
  });
});
