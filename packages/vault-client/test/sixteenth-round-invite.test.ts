import { afterAll, expect, it, vi } from "vitest";
import { newItemPayload } from "@vault/core";
import { MemoryStorage, type AccountApi } from "../src/index.js";
import { A, B, C, team, viewed, type View } from "./hostile-views.js";
import { autoVouchNewDevices } from "./fake-api.js";

/*
 * Security audit 2026-12-31, sixteenth round, finding 10: a new device of a team's founder is shown no list and no team. The user
 * accepts an invite there, which the server says is for the founder's own old team, and then shows that team from before B was
 * removed. The device took itself for the founder's, and trusted it.
 */
vi.setConfig({ testTimeout: 60_000 });
afterAll(() => autoVouchNewDevices(true));

type Row = { who: "founder" | "member"; invite: boolean; list: boolean };
it.each([
  [{ who: "founder", invite: true, list: false }, { open: false, unverified: null, moved: "team_key", reads: [] }],
  // Controls: no invite; the old list comes after it; an ordinary member of the team.
  [{ who: "founder", invite: false, list: false }, { open: true, unverified: true, moved: "team_unverified", reads: ["Secret"] }],
  [{ who: "founder", invite: true, list: true }, { open: false, unverified: null, moved: "team_trust_conflict", reads: [] }],
  [{ who: "member", invite: true, list: false }, { open: false, unverified: null, moved: "team_key", reads: [] }],
] as [Row, unknown][])("%o", async (o, want) => {
  const u = o.who === "founder" ? A : C;
  const w = await team([A, B, C]);
  const old = w.snap(u);
  const wrappedB = w.t.members.get(B)!.wrappedTeamKey!;
  await w.a.remove(w.id, B);
  await w.a.sync();
  expect(w.t.space.keyVersion).toBe(2);
  const view: View = { list: null, teams: false };
  const api: AccountApi = viewed(w.server, u, view);
  const x = await w.open(u, new MemoryStorage(), {
    ...api,
    listTeams: async () => ({ ...(await api.listTeams()), invites: view.teams ? [] : [{ id: "0190a0a0-0000-7000-8000-00000000abcd", teamId: w.id, inviterEmail: null, expiresAt: "2026-12-30T00:00:00.000Z" }] }),
    acceptInvite: async () => ({}) as never,
  });
  await x.sync();
  expect(x.deviceUnvouched()).toBe(false);
  if (o.invite) await x.acceptInvite((await x.invites())[0]!.id);
  w.replayTeam(u, old);
  view.teams = true;
  if (o.list) view.list = { enc: old.spaceList!.enc, revision: 100 };
  for (let i = 0; i < 3; i++) await x.sync();
  const v = x.team(w.id);
  await w.tryWrite(x);
  // A password from the user's own vault, moved into the team.
  const item = await x.personal.saveItem(null, newItemPayload({ name: "Moved" }), null);
  await x.sync();
  const moved = await x.moveToTeam(item, w.id, null).then(() => true, (e: { code?: string }) => e.code);
  const got = { open: !!v, unverified: v?.unverified ?? null, moved, reads: (await w.readWithKey1(B, wrappedB)).sort() };
  expect(got).toEqual(want);
});
