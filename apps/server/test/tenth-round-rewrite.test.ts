import { afterAll, describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { bearer, loginBody, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam } from "./helpers/team.js";

// Security review 2026-12-26, tenth round, finding 3: deleting a folder gives every item in it a new revision, so a tiny request
// makes the database write a whole vault again. In a team those rows count towards RESENT_BYTES_PER_HOUR; in My vault nothing
// counted them, so one account could fill the server's disk.
const { db } = withTestDb();
const HEAD = "v1.AAAAAAAAAAAAAAAA.";
const enc = (t = "x") => HEAD + t;
type H = Record<string, string>;
const LOOPS = 20;

const size = async () => Number((await db.sql`select pg_total_relation_size('items') n`)[0]!.n);
// The table is large afterwards: give the disk back.
afterAll(async () => void (await db.sql`truncate table items cascade`));

type Space = { auth: H; col: "user_id" | "team_id"; id: string; to: { teamId?: string; keyVersion?: number } };
/** Two folders, one in the other, and 10,000 small items in the inner one: what 10,000 ordinary saves leave behind, 18 MB in all. */
async function fill(s: ReturnType<typeof setup>, sp: Space) {
  const a = uuid(), b = uuid();
  const folder = (over = {}) => ({ parentId: null, nameEnc: enc("n"), baseRevision: null, ...sp.to, ...over });
  expect((await call(s, "PUT", `/api/folders/${a}`, sp.auth, folder())).status).toBe(201);
  expect((await call(s, "PUT", `/api/folders/${b}`, sp.auth, folder({ parentId: a }))).status).toBe(201);
  await db.sql`insert into items (id, ${db.sql(sp.col)}, key_version, folder_id, wrapped_item_key, payload_enc, revision)
    select gen_random_uuid(), ${sp.id}, ${sp.col === "team_id" ? 1 : null}, ${b}, ${enc("k".repeat(60))},
      ${HEAD} || (select string_agg(md5(random()::text || j::text), '') from generate_series(1, 54) j where g > 0), 1 from generate_series(1, 10000) g`;
  let [inner, outer] = [b, a];
  /** Deletes the inner folder (its items move up to the outer one), brings it back and puts the outer one in it: ready for the next time. */
  return async (): Promise<number> => {
    const only = sp.to.teamId ? { teamId: sp.to.teamId } : {};
    const d = await call(s, "DELETE", `/api/folders/${inner}`, sp.auth, only);
    if (d.status !== 200) return d.status;
    const r = (await (await call(s, "POST", `/api/folders/${inner}/restore`, sp.auth, only)).json()) as { revision: number };
    expect((await call(s, "PUT", `/api/folders/${inner}`, sp.auth, folder({ baseRevision: r.revision }))).status).toBe(200);
    const cur = Number((await db.sql`select revision from folders where id = ${outer}`)[0]!.revision);
    expect((await call(s, "PUT", `/api/folders/${outer}`, sp.auth, folder({ parentId: inner, baseRevision: cur }))).status).toBe(200);
    [inner, outer] = [outer, inner];
    return 200;
  };
}

describe("deleting a folder with every item in it, over and over", () => {
  it.each(["My vault", "a team"])("in %s: refused after about 256 MiB, before the rows are written again", async (where) => {
    const s = setup(db);
    const u = await newUser(s, "evil@example.com");
    const team = where === "a team" ? await makeTeam(s, u) : null;
    const again = await fill(s, team ? { auth: u.auth, col: "team_id", id: team.id, to: { teamId: team.id, keyVersion: 1 } } : { auth: u.auth, col: "user_id", id: u.userId, to: {} });
    const got: number[] = [];
    while (got.length < LOOPS && got.at(-1) !== 429) got.push(await again());
    expect(got.at(-1)).toBe(429);
    expect(got.length).toBeGreaterThan(5);
    expect(got.length).toBeLessThan(16);
    // Refused at once for a minute, and after it without writing the rows and taking them back.
    const before = await size();
    for (let n = 0; n < 3; n++) {
      s.now.t += 61_000;
      expect(await again()).toBe(429);
    }
    expect((await size()) - before).toBeLessThan(1_000_000);
    // Another vault of the account isn't held up, and an hour later this one goes on.
    expect((await call(s, "PUT", `/api/folders/${uuid()}`, u.auth, { parentId: null, nameEnc: enc("n"), baseRevision: null })).status).toBe(team ? 201 : 429);
    s.now.t += 3_600_000;
    const { accessToken } = (await (await s.post("/api/auth/login", loginBody(u.authKey, "evil@example.com"))).json()) as { accessToken: string };
    expect((await call(s, "PUT", `/api/folders/${uuid()}`, bearer(accessToken), { parentId: null, nameEnc: enc("n"), baseRevision: null })).status).toBe(201);
  }, 120_000);
});
