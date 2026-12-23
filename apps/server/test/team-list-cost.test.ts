import { describe, expect, it } from "vitest";
import type { SyncGate } from "../src/security/sync-gate.js";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam } from "./helpers/team.js";

const { db } = withTestDb();
const NOTES = 200_000;

/** A gate that refuses any answer over `max.bytes`, and every turn while `max.full`. */
function world() {
  const max = { bytes: Number.POSITIVE_INFINITY, full: false };
  const spent: { userId: string; spaceId: string | null; bytes: number }[] = [];
  let open = 0;
  const syncGate: SyncGate = {
    enter: async () => {
      if (max.full) return null;
      open++;
      return () => void open--;
    },
    spend: (userId, spaceId, bytes) => {
      if (bytes > max.bytes) return false;
      spent.push({ userId, spaceId, bytes });
      return true;
    },
  };
  return { s: setup(db, { syncGate }), max, spent, open: () => open };
}

describe("the team list counts towards the sync limits (security review 2026-12-23)", () => {
  it("in GET /api/teams and in the personal sync, apart from the personal vault's own bytes", async () => {
    const { s, max, spent, open } = world();
    const admin = await newUser(s, "admin@example.com");
    const team = await makeTeam(s, admin);
    const member = await fullMember(s, admin, team, "member@example.com");
    const notesEnc = "v1.AAAAAAAAAAAAAAAA." + "x".repeat(NOTES);
    expect((await call(s, "PUT", `/api/teams/${team.id}/notes`, admin.auth, { notesEnc, keyVersion: 1 })).status).toBeLessThan(300);

    for (const path of ["/api/teams", "/api/sync"]) {
      spent.length = 0;
      const res = await call(s, "GET", path, admin.auth);
      expect(res.status).toBe(200);
      const size = (await res.text()).length;
      const list = spent.filter((x) => x.spaceId === "teams");
      expect(list).toHaveLength(1);
      expect(list[0]!.userId).toBe(admin.userId);
      expect(list[0]!.bytes).toBeGreaterThan(NOTES);
      expect(list[0]!.bytes).toBeGreaterThan(size * 0.9);
    }
    // A member doesn't get the notes, and isn't charged for them.
    spent.length = 0;
    expect((await call(s, "GET", "/api/teams", member.auth)).status).toBe(200);
    expect(spent.find((x) => x.spaceId === "teams")!.bytes).toBeLessThan(NOTES);

    // Over the limit: refused, and the member's small one still goes.
    max.bytes = NOTES;
    for (const path of ["/api/teams", "/api/sync"]) {
      const res = await call(s, "GET", path, admin.auth);
      expect({ path, status: res.status }).toEqual({ path, status: 429 });
      expect(res.headers.get("retry-after")).toBe("30");
      expect((await call(s, "GET", path, member.auth)).status).toBe(200);
    }
    // Too many at once.
    max.full = true;
    expect((await call(s, "GET", "/api/teams", member.auth)).status).toBe(429);
    expect(open()).toBe(0);
  });
});
