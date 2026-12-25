import { describe, expect, it } from "vitest";
import postgres from "postgres";
import { createAccount, deriveRecoveryAuth } from "@vault/core";
import { FAST, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { TEST_DATABASE_URL } from "./helpers/config.js";
import { call } from "./helpers/team.js";

// Security review 2026-12-25, ninth round, finding 2: a sign-up for an address with an account waited for that account's row,
// which its owner can hold for long, with a database connection each. The row is held on a connection of its own here.
const { db } = withTestDb();
const HOLD = 3000;
async function run(signUps: number) {
  const s = setup(db);
  const u = await newUser(s, "mallory@example.com");
  const victim = await newUser(s, "victim@example.com");
  const acct = await createAccount("somebody else entirely", FAST);
  const signUp = { email: "mallory@example.com", ...acct.registration, recoveryAuth: await deriveRecoveryAuth(acct.secrets.recoveryKey) };
  const other = postgres(TEST_DATABASE_URL, { max: 1 });
  let taken!: () => void;
  const isTaken = new Promise<void>((r) => (taken = r));
  const held = other.begin(async (t) => {
    await t`select id from users where id = ${u.userId} for update`;
    taken();
    await new Promise((r) => setTimeout(r, HOLD));
  });
  await isTaken;
  const regs = Array.from({ length: signUps }, (_, i) => s.post("/api/auth/register", signUp, { "cf-connecting-ip": `203.0.113.${1 + Math.floor(i / 5)}` }));
  await new Promise((r) => setTimeout(r, 500));
  const t = Date.now();
  const res = await call(s, "GET", "/api/account", victim.auth);
  const waited = Date.now() - t;
  await held;
  const statuses = (await Promise.all(regs)).map((r) => r.status);
  await other.end();
  expect(res.status).toBe(200);
  expect(statuses).toHaveLength(signUps);
  return waited;
}
describe("an account's row held for 3 s", () => {
  it("control: no sign-ups, someone else is answered at once", async () => expect(await run(0)).toBeLessThan(300));
  it("twenty sign-ups: someone else is still answered at once", async () => expect(await run(20)).toBeLessThan(1000));
});
