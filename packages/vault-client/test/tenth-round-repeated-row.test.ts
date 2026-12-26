import { describe, expect, it } from "vitest";
import type { ItemDto } from "@vault/api-client";
import { generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, Vault, personalCrypto, spaceApi, teamCrypto } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security review 2026-12-26, tenth round, finding 4: a hostile server that names one row twice in a reset. What the held row was
// compared with was the last copy, but what was stored was the one with the highest revision: an old password came back
// without the warning. The same without a repeat, with a broken item key.
const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const TEAM = "0190a0a0-0000-7000-8000-0000000000ee";
const login = (password: string) => newItemPayload({ name: "Bank", password });
type Sync = Awaited<ReturnType<FakeApi["sync"]>>;

describe.each(["personal", "team"] as const)("%s vault", (kind) => {
  const team = kind === "team";
  const key = generateKey();
  const crypto = () => (team ? teamCrypto(key, { teamId: TEAM, keyVersion: 1 }) : personalCrypto(key));

  async function setup() {
    const api = new FakeApi();
    if (team) api.teamId = TEAM;
    /** What the hostile server says instead, once. */
    const lie: { next: ((r: Sync) => Sync) | null } = { next: null };
    const real = spaceApi(api, team ? TEAM : null);
    const hostile = {
      ...real,
      sync: async (since?: number, epoch?: string) => {
        const r = await real.sync(since, epoch);
        const f = lie.next;
        lie.next = null;
        return f ? f(r) : r;
      },
    };
    const storage = new MemoryStorage();
    const v = await Vault.open({ api: hostile, storage, crypto: crypto(), spaceId: team ? TEAM : "personal", userId: USER });
    const id = await v.saveItem(null, login("OLD"), null);
    await v.sync();
    const old = structuredClone(api.itemRows.get(id)!);
    await v.saveItem(id, login("NEW"), null);
    await v.sync();
    // Room for lower revisions.
    api.revision += 10;
    api.itemRows.set(id, { ...api.itemRows.get(id)!, revision: api.revision });
    await v.sync();
    const now = structuredClone(api.itemRows.get(id)!);
    const shown = () => v.items().find((i) => i.id === id);
    return { api, v, id, old, now, lie, shown, storage };
  }

  /** The server shows the item in the trash for one sync (it decides that), then answers with a reset. */
  async function attack(rows: (old: ItemDto, now: ItemDto) => ItemDto[]) {
    const s = await setup();
    s.lie.next = (r) => ({ ...r, revision: s.now.revision, items: [{ ...s.now, deletedAt: "2026-12-22T00:00:00.000Z" }] });
    await s.v.sync();
    expect(s.shown()?.deletedAt).not.toBeNull();
    s.lie.next = (r) => ({ ...r, reset: true, revision: s.now.revision, items: rows(s.old, s.now) });
    await s.v.sync();
    return s;
  }

  it("control: the older save alone is told", async () => {
    const s = await attack((old, now) => [{ ...old, revision: now.revision - 1 }]);
    expect(s.shown()?.payload.password).toBe("OLD");
    expect(s.v.status().warning?.code).toBe("older_copy_returned");
  });

  it("an answer that names the item twice isn't taken", async () => {
    const s = await attack((old, now) => [
      { ...old, revision: now.revision - 1 },
      { ...now, revision: now.revision - 2 },
    ]);
    expect(s.v.status().lastError?.code).toBe("repeated_id");
    expect(s.shown()?.payload.password).toBe("NEW");
    const kept = (await s.storage.load(USER, team ? TEAM : "personal"))!;
    expect(JSON.stringify(kept)).toContain(s.now.payloadEnc);
    // An honest answer goes on.
    await s.v.sync();
    expect(s.v.status().lastError).toBeNull();
  });

  it("nor one with another spelling of the id", async () => {
    const s = await attack((old, now) => [
      { ...old, revision: now.revision - 1 },
      { ...now, id: now.id.toUpperCase(), revision: now.revision - 2 },
    ]);
    expect(s.shown()?.payload.password).toBe("NEW");
  });

  it("the held content with a broken item key, then the older save: told", async () => {
    const s = await attack((_old, now) => [{ ...now, wrappedItemKey: now.wrappedItemKey.slice(0, -4) + "AAAA", revision: now.revision - 1, deletedAt: "2026-12-22T00:00:00.000Z" }]);
    s.lie.next = (r) => ({ ...r, revision: s.now.revision + 1, items: [{ ...s.old, revision: s.now.revision + 1 }] });
    await s.v.sync();
    const st = s.v.status();
    // Either this device's newer save stayed, or the older one is told.
    expect(s.shown()?.payload.password === "NEW" || st.warning?.code === "older_copy_returned").toBe(true);
  });

  it("a folder named twice isn't taken either", async () => {
    const s = await setup();
    const f = await s.v.saveFolder(null, "Old name", null);
    await s.v.sync();
    const row = structuredClone(s.api.folderRows.get(f)!);
    s.lie.next = (r) => ({ ...r, reset: true, folders: [row, { ...row, revision: row.revision - 1 }] });
    await s.v.sync();
    expect(s.v.status().lastError?.code).toBe("repeated_id");
  });
});
