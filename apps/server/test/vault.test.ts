import { describe, expect, it, vi } from "vitest";
import { v7 as uuid } from "uuid";
import { newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { purgeDeleted } from "../src/vault/purge.js";
import { startMaintenance } from "../src/maintenance.js";

const { db } = withTestDb();
const DAY = 86_400_000;
const HEAD = "v1.AAAAAAAAAAAAAAAA.";
const enc = (n = 8) => HEAD + "x".repeat(n);

type Dto = { id: string; revision: number; deletedAt: string | null; folderId?: string | null; parentId?: string | null };
type SyncBody = { revision: number; reset: boolean; folders: Dto[]; items: Dto[] };

async function world() {
  const s = setup(db);
  const a = await newUser(s, "a@example.com");
  const b = await newUser(s, "b@example.com");
  const call = (auth: Record<string, string>) => {
    const send = (method: string, path: string, body?: unknown) =>
      s.app.request(path, {
        method,
        headers: { "content-type": "application/json", ...auth },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    return {
      raw: (path: string) => send("GET", path),
      sync: async (since?: number) => {
        const r = await send("GET", since === undefined ? "/api/sync" : `/api/sync?since=${since}`);
        return { status: r.status, body: (await r.json()) as SyncBody };
      },
      putItem: (id: string, o: Partial<{ folderId: string | null; payloadEnc: string; baseRevision: number | null }> = {}) =>
        send("PUT", `/api/items/${id}`, { folderId: null, wrappedItemKey: enc(), payloadEnc: enc(), baseRevision: null, ...o }),
      putFolder: (id: string, o: Partial<{ parentId: string | null; nameEnc: string; baseRevision: number | null }> = {}) =>
        send("PUT", `/api/folders/${id}`, { parentId: null, nameEnc: enc(), baseRevision: null, ...o }),
      delItem: (id: string) => send("DELETE", `/api/items/${id}`),
      delFolder: (id: string) => send("DELETE", `/api/folders/${id}`),
      restoreItem: (id: string) => send("POST", `/api/items/${id}/restore`, {}),
      restoreFolder: (id: string) => send("POST", `/api/folders/${id}/restore`, {}),
    };
  };
  return { s, A: call(a.auth), B: call(b.auth), a, b };
}
const json = async <T = Dto>(r: Response) => (await r.json()) as T;
const userRev = async (s: Setup, userId: string) =>
  Number((await db.sql`select revision from users where id = ${userId}`)[0]!.revision);

describe("items", () => {
  it("create -> 201 and appears in a sync from 0 and a full sync", async () => {
    const { A } = await world();
    const id = uuid();
    const r = await A.putItem(id);
    expect(r.status).toBe(201);
    expect(await json(r)).toMatchObject({ id, revision: 1, deletedAt: null, folderId: null });
    const sync = await A.sync(0);
    expect(sync.body).toMatchObject({ revision: 1, reset: false });
    expect(sync.body.items.map((i) => i.id)).toEqual([id]);
    expect((await A.sync()).body.items).toHaveLength(1);
  });

  it("update with the right baseRevision -> 200 and a higher revision; stale or null -> 409 with current", async () => {
    const { A } = await world();
    const id = uuid();
    const v1 = await json(await A.putItem(id));
    const ok = await A.putItem(id, { payloadEnc: enc(20), baseRevision: v1.revision });
    expect(ok.status).toBe(200);
    const v2 = await json(ok);
    expect(v2.revision).toBeGreaterThan(v1.revision);

    const stale = await A.putItem(id, { baseRevision: v1.revision });
    expect(stale.status).toBe(409);
    const body = await json<{ code: string; current: Dto & { payloadEnc: string } }>(stale);
    expect(body.code).toBe("conflict");
    expect(body.current).toMatchObject({ id, revision: v2.revision, payloadEnc: enc(20) });

    expect((await A.putItem(id, { baseRevision: null })).status).toBe(409);
    // a rejected write changes nothing, not even the revision counter
    expect((await A.sync(0)).body.revision).toBe(v2.revision);
  });

  it("another user's id -> 404 on every route, and nothing leaks into their sync", async () => {
    const { A, B } = await world();
    const id = uuid();
    await A.putItem(id);
    for (const base of [null, 1]) {
      const r = await B.putItem(id, { baseRevision: base });
      expect(r.status).toBe(404);
      expect((await json<{ code: string }>(r)).code).toBe("not_found");
    }
    expect((await B.delItem(id)).status).toBe(404);
    expect((await B.restoreItem(id)).status).toBe(404);
    expect((await B.sync(0)).body.items).toEqual([]);
    expect((await A.sync(0)).body.items).toHaveLength(1);
  });

  it("a folderId of another user, a missing folder or a deleted folder -> 400", async () => {
    const { A, B } = await world();
    const f = uuid();
    await A.putFolder(f);
    expect((await B.putItem(uuid(), { folderId: f })).status).toBe(400);
    expect((await B.putFolder(uuid(), { parentId: f })).status).toBe(400);
    expect((await A.putItem(uuid(), { folderId: uuid() })).status).toBe(400);
    await A.delFolder(f);
    expect((await A.putItem(uuid(), { folderId: f })).status).toBe(400);
    expect((await A.sync()).body.items).toEqual([]);
  });

  it("delete is a soft delete visible in a delta sync, idempotent, and PUT on it is 409", async () => {
    const { A, a, s } = await world();
    const id = uuid();
    const v1 = await json(await A.putItem(id));
    const d = await A.delItem(id);
    expect(d.status).toBe(200);
    const deleted = await json(d);
    expect(deleted.deletedAt).not.toBeNull();
    expect(deleted.revision).toBeGreaterThan(v1.revision);

    const delta = await A.sync(v1.revision);
    expect(delta.body.items).toHaveLength(1);
    expect(delta.body.items[0]!.deletedAt).not.toBeNull();
    expect((await A.sync()).body.items).toEqual([]);

    const rev = await userRev(s, a.userId);
    const again = await A.delItem(id);
    expect(again.status).toBe(200);
    expect((await json(again)).revision).toBe(deleted.revision);
    expect(await userRev(s, a.userId)).toBe(rev);

    const put = await A.putItem(id, { baseRevision: deleted.revision });
    expect(put.status).toBe(409);
    expect((await json<{ current: Dto }>(put)).current.deletedAt).not.toBeNull();
  });

  it("restore clears deletedAt and bumps the revision", async () => {
    const { A } = await world();
    const id = uuid();
    await A.putItem(id);
    const deleted = await json(await A.delItem(id));
    const r = await A.restoreItem(id);
    expect(r.status).toBe(200);
    const restored = await json(r);
    expect(restored.deletedAt).toBeNull();
    expect(restored.revision).toBeGreaterThan(deleted.revision);
    expect((await A.sync()).body.items).toHaveLength(1);
    // restoring a live item is a no-op
    expect((await json(await A.restoreItem(id))).revision).toBe(restored.revision);
  });

  it("restore into a deleted folder puts the item at the root", async () => {
    const { A } = await world();
    const f = uuid();
    const i = uuid();
    await A.putFolder(f);
    await A.putItem(i, { folderId: f });
    await A.delItem(i);
    await A.delFolder(f);
    const r = await json(await A.restoreItem(i));
    expect(r.deletedAt).toBeNull();
    expect(r.folderId).toBeNull();
  });

  it("restore keeps the folder when it is still alive", async () => {
    const { A } = await world();
    const f = uuid();
    const i = uuid();
    await A.putFolder(f);
    await A.putItem(i, { folderId: f });
    await A.delItem(i);
    expect((await json(await A.restoreItem(i))).folderId).toBe(f);
  });

  it("two concurrent PUTs with the same baseRevision: exactly one 200 and one 409", async () => {
    const { A } = await world();
    const id = uuid();
    const v1 = await json(await A.putItem(id));
    const rs = await Promise.all([
      A.putItem(id, { payloadEnc: enc(11), baseRevision: v1.revision }),
      A.putItem(id, { payloadEnc: enc(12), baseRevision: v1.revision }),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("two concurrent creates of the same id: one 201 and one 409", async () => {
    const { A } = await world();
    const id = uuid();
    const rs = await Promise.all([A.putItem(id), A.putItem(id)]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("limits: payloadEnc over 65536 chars -> 400, exactly 65536 ok", async () => {
    const { A } = await world();
    expect((await A.putItem(uuid(), { payloadEnc: enc(65_536 - HEAD.length + 1) })).status).toBe(400);
    expect((await A.putItem(uuid(), { payloadEnc: enc(65_536 - HEAD.length) })).status).toBe(201);
  });

  it("limits: at most 10 000 items per user", async () => {
    const { A, a } = await world();
    await db.sql`insert into items (id, user_id, wrapped_item_key, payload_enc, revision)
      select gen_random_uuid(), ${a.userId}, 'v1.k', 'v1.p', 1 from generate_series(1, 10000)`;
    const r = await A.putItem(uuid());
    expect(r.status).toBe(400);
    expect((await json<{ code: string }>(r)).code).toBe("validation");
  });

  it("rejects bad ids, bad bodies and missing auth", async () => {
    const { A, s } = await world();
    expect((await A.putItem("not-a-uuid")).status).toBe(400);
    expect((await A.delItem("nope")).status).toBe(400);
    expect((await A.restoreItem("nope")).status).toBe(400);
    expect((await A.putFolder("nope")).status).toBe(400);
    expect((await A.putItem(uuid(), { payloadEnc: "plain text" })).status).toBe(400);
    expect((await s.app.request("/api/sync")).status).toBe(401);
    expect((await s.app.request(`/api/items/${uuid()}`, { method: "PUT", body: "{}" })).status).toBe(401);
  });
});

describe("folders", () => {
  it("create, update, stale -> 409 with current", async () => {
    const { A } = await world();
    const id = uuid();
    const v1 = await json(await A.putFolder(id));
    expect(v1.revision).toBe(1);
    const ok = await A.putFolder(id, { nameEnc: enc(30), baseRevision: v1.revision });
    expect(ok.status).toBe(200);
    const stale = await A.putFolder(id, { baseRevision: v1.revision });
    expect(stale.status).toBe(409);
    expect((await json<{ current: Dto }>(stale)).current.id).toBe(id);
    expect((await A.putFolder(id)).status).toBe(409);
  });

  it("another user's folder id -> 404", async () => {
    const { A, B } = await world();
    const id = uuid();
    await A.putFolder(id);
    expect((await B.putFolder(id)).status).toBe(404);
    expect((await B.delFolder(id)).status).toBe(404);
    expect((await B.restoreFolder(id)).status).toBe(404);
  });

  it("a cycle (A->B, then B->A), a self-parent and a deep cycle -> 400", async () => {
    const { A } = await world();
    const [x, y, z] = [uuid(), uuid(), uuid()];
    const fx = await json(await A.putFolder(x));
    await A.putFolder(y, { parentId: x });
    await A.putFolder(z, { parentId: y });
    expect((await A.putFolder(x, { parentId: x, baseRevision: fx.revision })).status).toBe(400);
    const direct = await A.putFolder(x, { parentId: y, baseRevision: fx.revision });
    expect(direct.status).toBe(400);
    expect((await json<{ code: string }>(direct)).code).toBe("validation");
    expect((await A.putFolder(x, { parentId: z, baseRevision: fx.revision })).status).toBe(400);
    // a legal move still works
    const fz = (await A.sync()).body.folders.find((f) => f.id === z)!;
    expect((await A.putFolder(z, { parentId: x, baseRevision: fz.revision })).status).toBe(200);
  });

  it("deleting a folder moves its items and subfolders to its parent, bumping their revisions", async () => {
    const { A, a, s } = await world();
    const [top, mid, sub] = [uuid(), uuid(), uuid()];
    const [i1, i2] = [uuid(), uuid()];
    await A.putFolder(top);
    await A.putFolder(mid, { parentId: top });
    await A.putFolder(sub, { parentId: mid });
    await A.putItem(i1, { folderId: mid });
    await A.putItem(i2, { folderId: top });
    const before = await userRev(s, a.userId);

    const d = await A.delFolder(mid);
    expect(d.status).toBe(200);
    const deleted = await json(d);
    expect(deleted.deletedAt).not.toBeNull();
    const rev = await userRev(s, a.userId);
    expect(rev).toBe(before + 1);
    expect(deleted.revision).toBe(rev);

    const { body } = await A.sync(before);
    const byId = (xs: Dto[], id: string) => xs.find((x) => x.id === id)!;
    expect(byId(body.items, i1)).toMatchObject({ folderId: top, revision: rev });
    expect(byId(body.folders, sub)).toMatchObject({ parentId: top, revision: rev });
    expect(body.items.find((i) => i.id === i2)).toBeUndefined();
    expect((await A.sync()).body.folders.map((f) => f.id).sort()).toEqual([top, sub].sort());
  });

  it("deleting a root folder moves its item to the root; idempotent", async () => {
    const { A, a, s } = await world();
    const f = uuid();
    const i = uuid();
    await A.putFolder(f);
    await A.putItem(i, { folderId: f });
    const d = await json(await A.delFolder(f));
    expect((await A.sync()).body.items[0]).toMatchObject({ id: i, folderId: null });
    const rev = await userRev(s, a.userId);
    const again = await A.delFolder(f);
    expect((await json(again)).revision).toBe(d.revision);
    expect(await userRev(s, a.userId)).toBe(rev);
  });

  it("restore clears deletedAt; the parent goes to the root when the parent is deleted", async () => {
    const { A } = await world();
    const [p, c] = [uuid(), uuid()];
    await A.putFolder(p);
    await A.putFolder(c, { parentId: p });
    await A.delFolder(c);
    await A.delFolder(p);
    const r = await json(await A.restoreFolder(c));
    expect(r.deletedAt).toBeNull();
    expect(r.parentId).toBeNull();
  });

  it("limits: nameEnc over 4096 chars -> 400", async () => {
    const { A } = await world();
    expect((await A.putFolder(uuid(), { nameEnc: enc(4096 - HEAD.length + 1) })).status).toBe(400);
    expect((await A.putFolder(uuid(), { nameEnc: enc(4096 - HEAD.length) })).status).toBe(201);
  });
});

describe("sync", () => {
  it("delta returns only newer rows; revision is the user's counter", async () => {
    const { A } = await world();
    const [i1, i2] = [uuid(), uuid()];
    await A.putItem(i1);
    const r2 = await json(await A.putItem(i2));
    const { body } = await A.sync(1);
    expect(body.items.map((i) => i.id)).toEqual([i2]);
    expect(body.revision).toBe(r2.revision);
    expect((await A.sync(r2.revision)).body.items).toEqual([]);
  });

  it("rejects a bad since with 400", async () => {
    const { A } = await world();
    for (const q of ["abc", "-1", "1.5", ""]) expect((await A.raw(`/api/sync?since=${q}`)).status).toBe(400);
  });

  it("a since from the future (server rolled back) resets", async () => {
    const { A } = await world();
    await A.putItem(uuid());
    const { body } = await A.sync(999);
    expect(body.reset).toBe(true);
    expect(body.items).toHaveLength(1);
  });
});

describe("purge", () => {
  it("removes rows deleted 31 days ago, keeps 29 days, ignores live rows", async () => {
    const { A, a } = await world();
    const now = new Date("2026-06-01T00:00:00Z");
    const [old, recent, live, oldFolder] = [uuid(), uuid(), uuid(), uuid()];
    for (const id of [old, recent, live]) await A.putItem(id);
    await A.putFolder(oldFolder);
    await A.delItem(old);
    await A.delItem(recent);
    await A.delFolder(oldFolder);
    await db.sql`update items set deleted_at = ${new Date(now.getTime() - 31 * DAY).toISOString()} where id = ${old}`;
    await db.sql`update items set deleted_at = ${new Date(now.getTime() - 29 * DAY).toISOString()} where id = ${recent}`;
    await db.sql`update folders set deleted_at = ${new Date(now.getTime() - 31 * DAY).toISOString()} where id = ${oldFolder}`;
    expect(await purgeDeleted(db, now)).toBe(2);
    const left = (await db.sql`select id from items`).map((r) => r.id).sort();
    expect(left).toEqual([recent, live].sort());
    expect(await db.sql`select 1 from folders`).toHaveLength(0);
    const [u] = await db.sql`select purged_revision from users where id = ${a.userId}`;
    expect(Number(u!.purged_revision)).toBeGreaterThan(0);
  });

  it("sync replies reset:true when since is older than the purged revision", async () => {
    const { A, a } = await world();
    const [old, other] = [uuid(), uuid()];
    await A.putItem(old); // rev 1
    await A.putItem(other); // rev 2
    await A.delItem(old); // rev 3
    const now = new Date("2026-06-01T00:00:00Z");
    await db.sql`update items set deleted_at = ${new Date(now.getTime() - 31 * DAY).toISOString()} where id = ${old}`;
    await purgeDeleted(db, now);
    const [u] = await db.sql`select purged_revision from users where id = ${a.userId}`;
    expect(Number(u!.purged_revision)).toBe(3);

    const stale = await A.sync(2);
    expect(stale.body.reset).toBe(true);
    expect(stale.body.items.map((i) => i.id)).toEqual([other]);
    expect((await A.sync(3)).body.reset).toBe(false);
    expect((await A.sync()).body.reset).toBe(false);
  });
});

describe("startMaintenance", () => {
  it("purges at once and on the interval, and stops", async () => {
    const { A } = await world();
    const clock = { t: new Date("2026-06-01T00:00:00Z") };
    const expire = () =>
      db.sql`update items set deleted_at = ${new Date(clock.t.getTime() - 31 * DAY).toISOString()} where deleted_at is not null`;
    const remaining = async () => (await db.sql`select 1 from items`).length;

    const id = uuid();
    await A.putItem(id);
    await A.delItem(id);
    await expire();
    const stop = startMaintenance({ db, clock: () => clock.t }, 40);
    await vi.waitFor(async () => expect(await remaining()).toBe(0), { timeout: 3000 });

    // a row that expires later is picked up by a later tick
    const id2 = uuid();
    await A.putItem(id2);
    await A.delItem(id2);
    await expire();
    await vi.waitFor(async () => expect(await remaining()).toBe(0), { timeout: 3000 });

    stop();
    await new Promise((r) => setTimeout(r, 100));
    const id3 = uuid();
    await A.putItem(id3);
    await A.delItem(id3);
    await expire();
    await new Promise((r) => setTimeout(r, 250));
    expect(await remaining()).toBe(1);
  });

  it("swallows errors and logs only the error name", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = () => {
      throw new TypeError("secret detail");
    };
    const broken = { sql: {}, orm: { selectDistinct: boom, delete: boom } } as never;
    const stop = startMaintenance({ db: broken, clock: () => new Date() }, 1000);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    stop();
    expect(JSON.stringify(spy.mock.calls)).not.toContain("secret detail");
    expect(JSON.stringify(spy.mock.calls)).toContain("TypeError");
    spy.mockRestore();
  });
});
