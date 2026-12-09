import { describe, expect, it } from "vitest";
import { newUser, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();

const ENC = "v1.AAAAAAAAAAAAAAAA.c3BhY2UtbGlzdA";
const ENC2 = "v1.BBBBBBBBBBBBBBBB.c3BhY2UtbGlzdDI";

const put = (s: Setup, body: unknown, h: Record<string, string> = {}) =>
  s.app.request("/api/account/space-list", {
    method: "PUT",
    headers: { "content-type": "application/json", ...h },
    body: JSON.stringify(body),
  });
const sync = async (s: Setup, h: Record<string, string>) => {
  const res = await s.app.request("/api/sync", { headers: h });
  expect(res.status).toBe(200);
  return (await res.json()) as { spaceList: { enc: string; revision: number } | null };
};

describe("space list", () => {
  it("sync returns spaceList null for a new user", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    expect((await sync(s, u.auth)).spaceList).toBeNull();
  });

  it("put with baseRevision 0 stores and returns revision 1; sync then returns it", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const res = await put(s, { enc: ENC, baseRevision: 0 }, u.auth);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ revision: 1 });
    expect((await sync(s, u.auth)).spaceList).toEqual({ enc: ENC, revision: 1 });
    const again = await put(s, { enc: ENC2, baseRevision: 1 }, u.auth);
    expect(await again.json()).toEqual({ revision: 2 });
    expect((await sync(s, u.auth)).spaceList).toEqual({ enc: ENC2, revision: 2 });
  });

  it("a stale baseRevision answers 409 with the current list", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    expect((await put(s, { enc: ENC, baseRevision: 0 }, u.auth)).status).toBe(200);
    const res = await put(s, { enc: ENC2, baseRevision: 0 }, u.auth);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; current: unknown };
    expect(body.code).toBe("conflict");
    expect(body.current).toEqual({ enc: ENC, revision: 1 });
    expect((await sync(s, u.auth)).spaceList).toEqual({ enc: ENC, revision: 1 });
  });

  it("a stale baseRevision with no stored list answers 409 with current null", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const res = await put(s, { enc: ENC, baseRevision: 3 }, u.auth);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { current: unknown }).current).toBeNull();
  });

  it("requires authentication", async () => {
    const s = setup(db);
    expect((await put(s, { enc: ENC, baseRevision: 0 })).status).toBe(401);
  });

  it("one user's put does not touch another user's list", async () => {
    const s = setup(db);
    const a = await newUser(s, "a@example.com");
    const b = await newUser(s, "b@example.com");
    expect((await put(s, { enc: ENC, baseRevision: 0 }, a.auth)).status).toBe(200);
    expect((await sync(s, b.auth)).spaceList).toBeNull();
    expect((await put(s, { enc: ENC2, baseRevision: 0 }, b.auth)).status).toBe(200);
    expect((await sync(s, a.auth)).spaceList).toEqual({ enc: ENC, revision: 1 });
  });

  it("an oversized or malformed enc answers 400", async () => {
    const s = setup(db);
    const u = await newUser(s, "a@example.com");
    const big = `v1.AAAAAAAAAAAAAAAA.${"A".repeat(256 * 1024)}`;
    expect((await put(s, { enc: big, baseRevision: 0 }, u.auth)).status).toBe(400);
    expect((await put(s, { enc: "nope", baseRevision: 0 }, u.auth)).status).toBe(400);
    expect((await put(s, { enc: ENC, baseRevision: -1 }, u.auth)).status).toBe(400);
  });
});
