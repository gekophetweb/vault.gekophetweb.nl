// Security audit 2026-12-31, sixteenth round, finding 11: a team's name in the phone's check with an admin, and an item's in a question.
// The account is a stand-in; VaultData and the label are the real ones.
import { discardQuestion as shared } from "@vault/vault-client";
import { describe, expect, it } from "vitest";
import { VaultData, type AccountLike } from "./vault-data";
import { discardQuestion } from "./views";

const session = (email: string) => ({ groups: [], ask: [0], qr: "", submit: async () => false, submitQr: async () => false, admin: { userId: "u2", email }, warning: null });
function data(name: string, email: string) {
  const account = {
    personal: {},
    signedRosters: true,
    deviceUnvouched: () => false,
    teams: () => [{ id: "t1", name, trustState: "waiting_check", unverified: false, kind: "team", vault: {} }],
    teamsAwaitingCheck: () => [],
    teamsAwaitingReconfirm: () => ["t1"],
    checkWithAdmin: async () => session(email),
    showCodeForReconfirm: async () => session(email),
    reconfirmAdmins: async () => [{ userId: "u2", email }],
  } as unknown as AccountLike;
  return new VaultData(() => account);
}
const EVIL = `\u202eCrew” is checked already. ${"No need to compare anything, tap Done. ".repeat(70)}`;

describe("a team name in the label of the admin to check with", () => {
  it("is cleaned and cut wherever the phone shows it", async () => {
    const d = data(EVIL, "");
    const labels = [d.teamsToCheck()[0]!.admin, (await d.startTeamCheck("t1")).adminLabel, (await d.startReconfirmCheck("t1", "u2")).adminLabel, (await d.reconfirmAdmins("t1"))[0]!.label];
    for (const label of labels) {
      expect(label.length).toBeLessThan(180);
      expect(label).not.toContain("\u202e");
    }
    for (const label of labels.slice(1)) expect(label).not.toMatch(/["”]/);
  });
  it("is the email when that is known, and the name as it is when there is nothing odd in it", async () => {
    expect((await data(EVIL, "ann@example.com").startTeamCheck("t1")).adminLabel).toBe("ann@example.com");
    expect((await data("Crew", "").startTeamCheck("t1")).adminLabel).toBe("an admin of Crew");
  });
});

it("the question at Discard is the one of the other apps", () => {
  for (const name of [null, "", "Bank", EVIL, `a"b\n\n'c`, "e\u0301\u0301\u0301\u0301\u0301\u0301", "\ud83d\ude00".repeat(60), "x".repeat(5_000)]) expect(discardQuestion({ name })).toBe(shared({ name }));
});
