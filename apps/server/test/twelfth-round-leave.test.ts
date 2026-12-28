import { expect, it } from "vitest";
import { createApiClient, type Tokens } from "@vault/api-client";
import { MemoryStorage, VaultAccount, type CheckSession } from "../../../packages/vault-client/src/index.js";
import { loginBody, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";

// Security audit 2026-12-27, twelfth round, finding 1: the real client against the real server app. Requests without a body went out
// unsigned, and the server refuses those: nobody could leave a team.
const { db } = withTestDb();
type SignedIn = Awaited<ReturnType<ReturnType<typeof createApiClient>["login"]>>;
const readOut = (asker: CheckSession, reader: CheckSession) => asker.ask.map((i) => reader.groups[i]!);

async function person(s: Setup, email: string) {
  const reg = await registerAndVerify(s, email);
  const b = (await (await s.post("/api/auth/login", loginBody(reg.authKey, email))).json()) as SignedIn;
  let tokens: Tokens | null = { accessToken: b.accessToken, refreshToken: b.refreshToken };
  const api = createApiClient({
    baseUrl: "http://x", getTokens: () => tokens, setTokens: (t) => void (tokens = t), onLoggedOut: () => void (tokens = null),
    fetch: ((u: string, i: RequestInit) => s.app.request(String(u).replace("http://x", ""), i)) as never,
  });
  const account = await VaultAccount.open({
    signedRosters: true, rotateSignKey: true, api, storage: new MemoryStorage(), userId: b.userId, accountKey: reg.acct.secrets.accountKey.slice(),
    accountKeyVersion: 1, userKeys: b.keys, now: () => new Date(s.now.t),
  });
  return { api, account, userId: b.userId as string, email };
}

async function world() {
  const s = setup(db);
  const admin = await person(s, "admin@example.com");
  const member = await person(s, "member@example.com");
  const waiting = await person(s, "waiting@example.com");
  const id = await admin.account.createTeam("Ops");
  await admin.account.sync();
  for (const p of [member, waiting]) {
    await admin.account.invite(id, p.email);
    await p.account.acceptInvite((await p.account.invites())[0]!.id);
    await p.account.sync();
  }
  const c = await admin.account.confirm(id, member.userId);
  const m = await member.account.checkWithAdmin(id);
  expect(await m.submit(readOut(m, c))).toBe(true);
  expect(await c.submit(readOut(c, m))).toBe(true);
  await c.commit();
  for (const p of [admin, member, waiting]) await p.account.sync();
  // From here on the server takes no unsigned team change of theirs.
  const signs = await db.sql`select email from users where signs_team_changes order by email`;
  expect(signs.map((r) => r.email)).toEqual(["admin@example.com", "member@example.com", "waiting@example.com"]);
  const members = async () => (await admin.api.listMembers(id)).members.map((m) => m.email).sort();
  return { admin, member, waiting, id, members };
}

it("a confirmed member can leave, and so can one who isn't confirmed yet", async () => {
  const { member, waiting, id, members } = await world();
  await member.account.leave(id);
  await waiting.account.leave(id);
  expect(await members()).toEqual(["admin@example.com"]);
});

it("an admin can remove someone who isn't confirmed yet", async () => {
  const { admin, waiting, id, members } = await world();
  await admin.account.remove(id, waiting.userId);
  expect(await members()).toEqual(["admin@example.com", "member@example.com"]);
});

it("an admin can give a suspended member their access back", async () => {
  const { admin, member, id } = await world();
  await admin.api.suspendMember(id, member.userId, admin.account.signTeamChange);
  await expect(member.api.teamSync(id)).rejects.toMatchObject({ status: expect.any(Number) });
  await admin.account.giveAccessBack(id, member.userId);
  expect((await member.api.teamSync(id)).items).toEqual([]);
});
