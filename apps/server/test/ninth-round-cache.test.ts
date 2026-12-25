import { expect, it } from "vitest";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam } from "./helpers/team.js";

// Security review 2026-12-25, ninth round, finding 8: the API's answers said nothing about being kept, so a browser wrote
// colleagues' addresses to its disk cache, where they stayed after signing out.
const { db } = withTestDb();

it("no answer of the API may be kept by the browser, but for the list of regions", async () => {
  const s = setup(db, {});
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  await fullMember(s, admin, team, "colleague@example.com");
  const seen: Record<string, { status: number; cache: string | null; address: boolean }> = {};
  for (const path of ["/api/account", "/api/account/sessions", "/api/sync", "/api/teams", `/api/teams/${team.id}/members`, `/api/teams/${team.id}/audit`]) {
    const r = await call(s, "GET", path, admin.auth);
    seen[path.replace(team.id, ":id")] = { status: r.status, cache: r.headers.get("cache-control"), address: /@example\.com/.test(await r.text()) };
  }
  for (const v of Object.values(seen)) expect(v).toMatchObject({ status: 200, cache: "no-store" });
  expect(seen["/api/teams/:id/members"]!.address).toBe(true);
  expect(seen["/api/teams/:id/audit"]!.address).toBe(true);
  // Refusals too, and the public one keeps its own.
  expect((await call(s, "GET", "/api/account", {})).headers.get("cache-control")).toBe("no-store");
  expect((await call(s, "GET", "/api/nothing", {})).headers.get("cache-control")).toBe("no-store");
  expect((await call(s, "GET", "/api/regions", {})).headers.get("cache-control")).toBe("public, max-age=300");
});
