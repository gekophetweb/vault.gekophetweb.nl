import { expect, it } from "vitest";
import { TEAM_SIGNATURE_HEADER } from "@vault/api-client";
import { createSignKeys, signEncryptionKey, signTeamChange } from "@vault/core";
import { newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security review 2026-12-25, ninth round, finding 2: the first signed team change marks the account in the user's row, and
// did so without waiting its turn, so requests that waited for that row held a connection each.
const { db } = withTestDb();

it("fourteen first signed requests while the account's row is held: everybody else still gets a database connection", async () => {
  const s = setup(db);
  const u = await newUser(s, "mallory@example.com");
  const victim = await newUser(s, "victim@example.com");
  const { keys, upload } = await createSignKeys((await import("@vault/core")).generateKey());
  expect((await call(s, "PUT", "/api/account/sign-key", u.auth, { ...upload, keySig: signEncryptionKey(keys, u.userId, u.keys.publicKey) })).status).toBe(204);
  const path = "/api/account/signs-team-changes";
  const signature = await signTeamChange(keys, { userId: u.userId, method: "POST", path, accessToken: u.auth.authorization.slice(7), body: "" });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const ready = new Promise<void>((r) => (locked = r));
  const holder = db.sql.begin(async (sql) => {
    await sql`select 1 from users where id = ${u.userId} for update`;
    locked();
    await held;
  });
  await ready;
  const sent = Array.from({ length: 14 }, () => Promise.resolve(call(s, "POST", path, { ...u.auth, [TEAM_SIGNATURE_HEADER]: signature })));
  await new Promise((r) => setTimeout(r, 700));
  const answered = await Promise.race([
    Promise.resolve(call(s, "GET", "/api/account", victim.auth)).then((r) => r.status),
    new Promise<"waits">((r) => setTimeout(() => r("waits"), 2000)),
  ]);
  release();
  await holder;
  const statuses = (await Promise.all(sent)).map((r) => r.status);
  expect(statuses.every((x) => x === 204)).toBe(true);
  expect(answered).toBe(200);
});
