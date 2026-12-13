import type { UserKeysDto } from "@vault/api-client";
import { generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, VaultAccount } from "@vault/vault-client";
// The in-memory team server of the vault-client tests (users, personal spaces, teams).
import { FakeServer } from "../../../../packages/vault-client/test/fake-api";
import { IdbStorage } from "../idb-storage";
import { Session } from "../session";
import { USER_ID, fakeServer } from "./fake-server";

export const B_ID = "0190a000-0000-7000-8000-0000000000b2";
export const B_EMAIL = "b@example.com";

/**
 * The signed-in user (a@example.com, the fake auth server's account) plus another user B with
 * their own VaultAccount, on one FakeServer that holds the personal spaces and the teams. Auth and
 * account routes go to the fake auth server (fetch); the account's vault and team calls to the
 * FakeServer.
 */
export async function teamWorld() {
  const server = await fakeServer();
  const world = new FakeServer();
  world.addUser(USER_ID, "a@example.com", server.state.keys as UserKeysDto);
  world.addUser(B_ID, B_EMAIL);
  const b = await VaultAccount.open({
    signedRosters: false,
    api: world.client(B_ID),
    storage: new MemoryStorage(),
    userId: B_ID,
    accountKey: generateKey(),
    userKeys: null,
  });
  const storage = new IdbStorage(`teams-${Math.random()}`);
  const api = world.client(USER_ID);
  // The fake server leaves inviterEmail empty; the real one names the inviter.
  const listTeams = api.listTeams;
  api.listTeams = async () => {
    const r = await listTeams();
    return { ...r, invites: r.invites.map((i) => ({ ...i, inviterEmail: B_EMAIL })) };
  };
  // Release A (signed member lists off); signed-teams.test.tsx turns them on per test.
  const session = new Session({ storage, local: localStorage, fetch: server.fetch, baseUrl: "", accountApi: api, signedRosters: false });
  await session.ready;
  await session.completeLogin(await session.prepareLogin("a@example.com", server.password));
  await session.syncAndWait();
  return { server, world, session, storage, b };
}

export type TeamWorld = Awaited<ReturnType<typeof teamWorld>>;

/** A team B administers with the signed-in user as a confirmed member (or admin). */
export async function sharedTeam(w: TeamWorld, name: string, role: "member" | "admin" = "member"): Promise<string> {
  const id = await w.b.createTeam(name);
  await w.b.invite(id, "a@example.com");
  const account = w.session.account!;
  const invite = (await account.invites()).find((i) => i.teamId === id)!;
  await account.acceptInvite(invite.id);
  await (await w.b.confirm(id, USER_ID)).commit();
  if (role === "admin") await w.b.setRole(id, USER_ID, "admin");
  await w.b.sync();
  await w.session.syncAndWait();
  return id;
}

/** Saves an item in B's copy of the team and syncs both sides. */
export async function teamItem(w: TeamWorld, teamId: string, name: string, username = ""): Promise<string> {
  const id = await w.b.team(teamId)!.vault.saveItem(null, newItemPayload({ name, username }), null);
  await w.b.sync();
  await w.session.syncAndWait();
  return id;
}
