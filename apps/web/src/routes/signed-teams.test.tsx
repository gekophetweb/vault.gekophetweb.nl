import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VaultError } from "@vault/core";
import { CHECK_REQUIRED, MEMBER_CHECK_NEEDED, type CheckSession, type VaultAccount } from "@vault/vault-client";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { B_EMAIL, B_ID, sharedTeam, teamWorld } from "../test/teams";

beforeEach(() => {
  installFastArgon2();
});

const GROUPS = Array.from({ length: 12 }, (_, i) => String(20000 + i * 7));

function check(): CheckSession & { passes: boolean } {
  const s = {
    passes: true,
    groups: GROUPS,
    ask: [0, 4],
    qr: "qr",
    submit: vi.fn(async (typed: readonly string[]) => typed[0] === GROUPS[0] && typed[1] === GROUPS[4]),
    submitQr: vi.fn(async () => true),
  };
  return s;
}

const signed = (account: VaultAccount, on = true) => Object.defineProperty(account, "signedRosters", { value: on });
/** `account.teams()` with every team in `state` (a stable array, as the app's store needs). */
function trustAs(account: VaultAccount, state: "trusted" | "legacy" | "waiting_check" | "unverifiable") {
  const orig = account.teams.bind(account);
  let source: unknown = null;
  let mapped: ReturnType<typeof orig> = [];
  vi.spyOn(account, "teams").mockImplementation(() => {
    const t = orig();
    if (t !== source) {
      source = t;
      mapped = t.map((x) => ({ ...x, trustState: state }));
    }
    return mapped;
  });
}
const typeRight = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "Next: type their groups" }));
  await user.type(screen.getByLabelText("Group 1"), GROUPS[0]!);
  await user.type(screen.getByLabelText("Group 5"), GROUPS[4]!);
  await user.click(screen.getByRole("button", { name: "Check" }));
};

describe("release A (signedRosters off)", () => {
  it("shows nothing new on the Teams page", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops");
    renderAt(w.session, "/teams");
    await screen.findByRole("region", { name: "Your teams" });
    expect(screen.queryByText(/check/i)).toBeNull();
    w.session.dispose();
  });
});

describe("Confirm (admin) with signed lists", () => {
  it("keeps Confirm disabled until the check passed, then commits", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    await account.invite(teamId, B_EMAIL);
    const commit = vi.fn(async () => {});
    const session = Object.assign(check(), { fingerprint: "ABCD", commit });
    vi.spyOn(account, "confirm").mockResolvedValue(session);
    vi.spyOn(account, "members").mockResolvedValue({
      members: [
        { userId: B_ID, email: B_EMAIL, role: "member", status: "accepted" },
        { userId: "me", email: "a@example.com", role: "admin", status: "confirmed" },
      ],
      invites: [],
      pendingRemovals: [],
    } as never);
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    await user.click(await screen.findByRole("button", { name: `Confirm ${B_EMAIL}` }));
    const dialog = within(await screen.findByRole("dialog"));
    const confirmBtn = await dialog.findByRole("button", { name: "Confirm" });
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(true);
    expect(dialog.queryByText("ABCD")).toBeNull();
    await typeRight(user);
    await waitFor(() => expect((dialog.getByRole("button", { name: "Confirm" }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(dialog.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(commit).toHaveBeenCalled());
    w.session.dispose();
  });
});

describe("Teams page (member) with signed lists", () => {
  it("an accepted invite offers a check with the admin; Done after it passed", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await w.b.createTeam("Ops");
    await w.b.invite(teamId, "a@example.com");
    vi.spyOn(account, "checkWithAdmin").mockResolvedValue(Object.assign(check(), { admin: { userId: B_ID, email: B_EMAIL }, warning: null }));
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    await user.click(await screen.findByRole("button", { name: "Accept" }));
    await user.click(await screen.findByRole("button", { name: "Check with an admin" }));
    expect(await screen.findByText(`Check with ${B_EMAIL}`)).toBeTruthy();
    expect(screen.getByText(/becomes the admin you trust/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await typeRight(user);
    expect(await screen.findByText("Checked: the number matches.")).toBeTruthy();
    w.session.dispose();
  });

  it("warns when the admin to check with wasn't an admin before", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await w.b.createTeam("Ops");
    await w.b.invite(teamId, "a@example.com");
    vi.spyOn(account, "checkWithAdmin").mockResolvedValue(
      Object.assign(check(), { admin: { userId: B_ID, email: B_EMAIL }, warning: "not_admin_before" as const }),
    );
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    await user.click(await screen.findByRole("button", { name: "Accept" }));
    await user.click(await screen.findByRole("button", { name: "Check with an admin" }));
    expect((await screen.findByRole("alert")).textContent).toContain(`${B_EMAIL} wasn't an admin of this team`);
    w.session.dispose();
  });

  it("a check before the admin opened the confirmation says so, not \"Not found\" (R40b)", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await w.b.createTeam("Ops");
    await w.b.invite(teamId, "a@example.com");
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    await user.click(await screen.findByRole("button", { name: "Accept" }));
    await user.click(await screen.findByRole("button", { name: "Check with an admin" }));
    expect(await screen.findByText("Your admin hasn't opened your confirmation yet — ask them to start it, then try again.")).toBeTruthy();
    expect(screen.queryByText("Not found")).toBeNull();
    w.session.dispose();
  });

  it("names the admin to check with by email (R38), closed or open", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops");
    // Joined under release A (key held here), then this device switched to signed lists.
    signed(account);
    vi.spyOn(account, "teamsAwaitingCheck").mockReturnValue([{ id: "closed-team", trustState: "waiting_check", admin: B_ID, adminEmail: B_EMAIL }]);
    const orig = account.teams.bind(account);
    let mapped: ReturnType<typeof orig> = [];
    let source: unknown = null;
    vi.spyOn(account, "teams").mockImplementation(() => {
      const t = orig();
      if (t !== source) {
        source = t;
        mapped = t.map((x) => (x.id === teamId ? { ...x, trustState: "waiting_check" as const, checkAdmin: B_ID, checkAdminEmail: "c@example.com" } : x));
      }
      return mapped;
    });
    renderAt(w.session, "/teams");
    expect(await screen.findByText(`Waiting for your check with ${B_EMAIL}`)).toBeTruthy();
    expect(await screen.findByText("Waiting for your check with c@example.com")).toBeTruthy();
    w.session.dispose();
  });

  it("an admin with no email shows 'an admin of <team name>'", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops");
    // Joined under release A (key held here), then this device switched to signed lists.
    signed(account);
    vi.spyOn(account, "teamsAwaitingCheck").mockReturnValue([{ id: teamId, trustState: "waiting_check" }]);
    vi.spyOn(account, "checkWithAdmin").mockResolvedValue(Object.assign(check(), { admin: { userId: B_ID, email: "" }, warning: null }));
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    expect(await screen.findByText("Waiting for your check with an admin of Ops")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Check with an admin" }));
    expect(await screen.findByText("Check with an admin of Ops")).toBeTruthy();
    w.session.dispose();
  });

  it("a team that can't be verified here is listed with its line, and no check (R37)", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops");
    // Joined under release A (key held here), then this device switched to signed lists.
    signed(account);
    vi.spyOn(account, "teamsAwaitingCheck").mockReturnValue([{ id: "closed-team", trustState: "unverifiable" }]);
    trustAs(account, "unverifiable");
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams that can't be verified here" }));
    expect(block.getAllByText("This team's key or member list can't be verified on this device.")).toHaveLength(2);
    expect(block.getByText("A team")).toBeTruthy();
    expect(block.getByText("Ops")).toBeTruthy();
    expect(block.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("region", { name: "Teams waiting for your check" })).toBeNull();
    void teamId;
    w.session.dispose();
  });

  it("a conflict shows the member-list copy and Check again", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops");
    // Joined under release A (key held here), then this device switched to signed lists.
    signed(account);
    vi.spyOn(account, "teamsAwaitingCheck").mockReturnValue([{ id: teamId, trustState: "conflict", admin: B_ID }]);
    vi.spyOn(account, "checkWithAdmin").mockResolvedValue(Object.assign(check(), { admin: { userId: B_ID, email: B_EMAIL }, warning: null }));
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    expect(
      await screen.findByText("This team's member list doesn't match on your devices — check again with an admin"),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await user.click(await screen.findByRole("button", { name: "Next: type their groups" }));
    expect(await screen.findByLabelText("Group 1")).toBeTruthy();
    w.session.dispose();
  });
});

describe("Team settings with signed lists", () => {
  it("a legacy team shows the sign banner, lists blocked members and signs when none is blocked", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    const draft = vi.spyOn(account, "firstListDraft");
    draft.mockResolvedValueOnce({ members: [], blocked: [{ userId: B_ID, email: B_EMAIL, reason: "no_sign_key" }], listed: [] });
    trustAs(account, "legacy");
    const sign = vi.spyOn(account, "signFirstList").mockResolvedValue();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const banner = within(await screen.findByRole("region", { name: "Sign this team's member list" }));
    expect(await banner.findByText(B_EMAIL)).toBeTruthy();
    expect((banner.getByRole("button", { name: "Sign member list" }) as HTMLButtonElement).disabled).toBe(true);
    w.session.dispose();
    expect(sign).not.toHaveBeenCalled();
  });

  it("signs the first list when nobody is blocked", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "legacy");
    const draft = {
      members: [],
      blocked: [],
      listed: [
        { userId: "me", email: "a@example.com", role: "admin" as const, adminOnServer: false },
        { userId: B_ID, email: B_EMAIL, role: "member" as const, adminOnServer: true },
        { userId: "c", email: "c@example.com", role: "member" as const, adminOnServer: false },
      ],
    };
    vi.spyOn(account, "firstListDraft").mockResolvedValue(draft);
    const sign = vi.spyOn(account, "signFirstList").mockResolvedValue();
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const banner = within(await screen.findByRole("region", { name: "Sign this team's member list" }));
    // Each member with the role the list gives them (R36), and the server's other admins marked (R35).
    const list = within(await banner.findByRole("list", { name: "Members on the signed list" }));
    const rows = list.getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("a@example.com"),
      expect.stringContaining(B_EMAIL),
      expect.stringContaining("c@example.com"),
    ]);
    expect(within(rows[0]!).getByText("Admin")).toBeTruthy();
    expect(within(rows[1]!).getByText("Member")).toBeTruthy();
    expect(within(rows[1]!).getByText("Admin on the server — check with them, then make them admin.")).toBeTruthy();
    expect(within(rows[2]!).queryByText(/Admin on the server/)).toBeNull();
    const btn = banner.getByRole("button", { name: "Sign member list" }) as HTMLButtonElement;
    await waitFor(() => expect(btn.disabled).toBe(false));
    await user.click(btn);
    // The draft shown is the one signed.
    await waitFor(() => expect(sign).toHaveBeenCalledWith(teamId, draft));
    w.session.dispose();
  });

  it("roles come from the trusted list; making someone an admin without a check opens the check with them (R35)", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops", "admin");
    // Joined under release A (key held here), then this device switched to signed lists.
    signed(account);
    trustAs(account, "trusted");
    // B is an admin on the server, a member in the list this device trusts.
    vi.spyOn(account, "listedRoles").mockReturnValue(new Map([[B_ID, "member"]]));
    const message = "Check the safety number with them before you make them an admin.";
    const setRole = vi.spyOn(account, "setRole").mockRejectedValue(new VaultError(CHECK_REQUIRED, message));
    const checkMember = vi.spyOn(account, "checkMember").mockResolvedValue(check());
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const select = (await screen.findByLabelText(`Role of ${B_EMAIL}`)) as HTMLSelectElement;
    expect(select.value).toBe("member");
    await user.selectOptions(select, "admin");
    expect(await screen.findByText(message)).toBeTruthy();
    expect(setRole).toHaveBeenCalledWith(teamId, B_ID, "admin");
    await user.click(await screen.findByRole("button", { name: "Next: type their groups" }));
    expect(await screen.findByLabelText("Group 1")).toBeTruthy();
    expect(checkMember).toHaveBeenCalledWith(teamId, B_ID);
    w.session.dispose();
  });

  it("offers the check only with members whose check admin is this admin (R38)", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops", "admin");
    // Joined under release A (key held here), then this device switched to signed lists.
    signed(account);
    trustAs(account, "trusted");
    vi.spyOn(account, "membersAwaitingMyCheck").mockResolvedValue([]);
    renderAt(w.session, `/teams/${teamId}/settings`);
    await screen.findByLabelText(`Role of ${B_EMAIL}`);
    await waitFor(() => expect(account.membersAwaitingMyCheck).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: `Check with ${B_EMAIL}` })).toBeNull();
    w.session.dispose();
  });

  it("an admin can check with a confirmed member of a signed team", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops", "admin");
    // Joined under release A (key held here), then this device switched to signed lists.
    signed(account);
    trustAs(account, "trusted");
    const awaiting = vi.spyOn(account, "membersAwaitingMyCheck").mockResolvedValue([B_ID]);
    const checkMember = vi.spyOn(account, "checkMember").mockResolvedValue(check());
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    await user.click(await screen.findByRole("button", { name: `Check with ${B_EMAIL}` }));
    expect(awaiting).toHaveBeenCalledWith(teamId);
    await user.click(await screen.findByRole("button", { name: "Next: type their groups" }));
    expect(await screen.findByLabelText("Group 1")).toBeTruthy();
    expect(checkMember).toHaveBeenCalledWith(teamId, B_ID);
    w.session.dispose();
  });

  it("a key change stopped for a member's check offers the check with them at once, without a reload", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops", "admin");
    signed(account);
    // Trusted, with whatever error the account records next (a stable array, as the app's store needs).
    const orig = account.teams.bind(account);
    let error: { code: string; message: string; at: string } | null = null;
    let source: unknown = null;
    let shownError: unknown = null;
    let mapped: ReturnType<typeof orig> = [];
    vi.spyOn(account, "teams").mockImplementation(() => {
      const t = orig();
      if (t !== source || error !== shownError) {
        source = t;
        shownError = error;
        mapped = t.map((x) => ({ ...x, trustState: "trusted" as const, lastError: error }));
      }
      return mapped;
    });
    let awaitingMine: string[] = [];
    vi.spyOn(account, "membersAwaitingMyCheck").mockImplementation(async () => awaitingMine);
    renderAt(w.session, `/teams/${teamId}/settings`);
    await screen.findByLabelText(`Role of ${B_EMAIL}`);
    await waitFor(() => expect(account.membersAwaitingMyCheck).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: `Check with ${B_EMAIL}` })).toBeNull();

    // The rotation stops: B must be checked first. Key version and member count stay the same.
    awaitingMine = [B_ID];
    error = { code: MEMBER_CHECK_NEEDED, message: "Check with b@example.com before the key can change", at: new Date().toISOString() };
    (account as unknown as { emit(): void }).emit();
    expect(await screen.findByRole("button", { name: `Check with ${B_EMAIL}` })).toBeTruthy();
    w.session.dispose();
  });
});

describe("Teams page with rotateSignKey: a new key waiting for an admin", () => {
  it("each team in teamsAwaitingReconfirm says it waits for an admin to check the new key", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops");
    signed(account);
    vi.spyOn(account, "teamsAwaitingReconfirm").mockReturnValue([teamId]);
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams waiting for an admin" }));
    expect(block.getByText("Ops")).toBeTruthy();
    expect(block.getByText("Waiting for an admin to check your new key")).toBeTruthy();
    w.session.dispose();
  });

  it('"Check with" an admin shows this user\'s code for the re-confirm and checks theirs; Done after it passed', async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops");
    signed(account);
    vi.spyOn(account, "teamsAwaitingReconfirm").mockReturnValue([teamId]);
    vi.spyOn(account, "reconfirmAdmins").mockResolvedValue([{ userId: B_ID, email: B_EMAIL }]);
    const show = vi.spyOn(account, "showCodeForReconfirm").mockResolvedValue(Object.assign(check(), { admin: { userId: B_ID, email: B_EMAIL } }));
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams waiting for an admin" }));
    await user.click(await block.findByRole("button", { name: `Check with ${B_EMAIL}` }));
    expect(show).toHaveBeenCalledWith(teamId, B_ID);
    expect(await screen.findByText(`Check with ${B_EMAIL}`, { selector: "h3" })).toBeTruthy();
    await typeRight(user);
    expect(await screen.findByText("Checked: the number matches.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Safety-number check" })).toBeNull());
    w.session.dispose();
  });

  it("a team closed at another admin's hand-over that still waits for their re-confirm offers the check with them too", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops");
    signed(account);
    // Two admins who both changed keys: this device waits for its check with B, and B still has to re-confirm it.
    vi.spyOn(account, "teamsAwaitingCheck").mockReturnValue([{ id: teamId, trustState: "waiting_check", admin: B_ID, adminEmail: B_EMAIL }]);
    vi.spyOn(account, "teamsAwaitingReconfirm").mockReturnValue([teamId]);
    vi.spyOn(account, "reconfirmAdmins").mockResolvedValue([{ userId: B_ID, email: B_EMAIL }]);
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams waiting for an admin" }));
    expect(block.getByText("Waiting for an admin to check your new key")).toBeTruthy();
    expect(await block.findByRole("button", { name: `Check with ${B_EMAIL}` })).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Teams waiting for your check" })).getByText(`Waiting for your check with ${B_EMAIL}`)).toBeTruthy();
    w.session.dispose();
  });

  it("nothing about it when no team waits", async () => {
    const w = await teamWorld();
    signed(w.session.account!);
    await sharedTeam(w, "Ops");
    renderAt(w.session, "/teams");
    await screen.findByRole("region", { name: "Your teams" });
    expect(screen.queryByText("Waiting for an admin to check your new key")).toBeNull();
    w.session.dispose();
  });
});

describe("Members (admin) with rotateSignKey: a member's new account key", () => {
  it('"Check again" runs the check and commits; the member leaves the list', async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    vi.spyOn(account, "members").mockResolvedValue({
      members: [
        { userId: B_ID, email: B_EMAIL, role: "member", status: "confirmed" },
        { userId: "0190a000-0000-7000-8000-000000000001", email: "a@example.com", role: "admin", status: "confirmed" },
      ],
      invites: [],
      pendingRemovals: [],
    } as never);
    let committed = false;
    const commit = vi.fn(async () => {
      committed = true;
    });
    const reconfirm = vi.spyOn(account, "reconfirm").mockResolvedValue(Object.assign(check(), { commit }) as never);
    vi.spyOn(account, "membersToReconfirm").mockImplementation(async () => (committed ? [] : [B_ID]));
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByText("New account key — check the safety number again")).toBeTruthy();
    // Not offered the member check for the same person.
    expect(screen.queryByRole("button", { name: `Check with ${B_EMAIL}` })).toBeNull();

    await user.click(screen.getByRole("button", { name: `Check again with ${B_EMAIL}` }));
    expect(reconfirm).toHaveBeenCalledWith(teamId, B_ID);
    await screen.findByText(`Check with ${B_EMAIL}`);
    // The list is sent only once the check passed.
    expect(commit).not.toHaveBeenCalled();
    await typeRight(user);
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("New account key — check the safety number again")).toBeNull());
    expect(screen.queryByRole("button", { name: `Check again with ${B_EMAIL}` })).toBeNull();
    w.session.dispose();
  });

  it('after the admin\'s hand-over: "Members need to check with you again", with Check with per member', async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    vi.spyOn(account, "members").mockResolvedValue({
      members: [{ userId: B_ID, email: B_EMAIL, role: "member", status: "confirmed" }],
      invites: [],
      pendingRemovals: [],
    } as never);
    vi.spyOn(account, "membersToRecheckAfterHandover").mockResolvedValue([B_ID]);
    vi.spyOn(account, "membersAwaitingMyCheck").mockResolvedValue([B_ID]);
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByText("Members need to check with you again")).toBeTruthy();
    expect(screen.getByText("Needs to check with you again")).toBeTruthy();
    expect(screen.getByRole("button", { name: `Check with ${B_EMAIL}` })).toBeTruthy();
    w.session.dispose();
  });

  it("no such notice when nobody has to check again", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    const recheck = vi.spyOn(account, "membersToRecheckAfterHandover").mockResolvedValue([]);
    renderAt(w.session, `/teams/${teamId}/settings`);
    await waitFor(() => expect(recheck).toHaveBeenCalled());
    expect(screen.queryByText("Members need to check with you again")).toBeNull();
    w.session.dispose();
  });

  it("a re-confirm that fails to send shows its error and the member stays in the list", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    vi.spyOn(account, "members").mockResolvedValue({
      members: [{ userId: B_ID, email: B_EMAIL, role: "member", status: "confirmed" }],
      invites: [],
      pendingRemovals: [],
    } as never);
    const commit = vi.fn(async () => {
      throw new VaultError("roster_invalid", "The member list changed. Try again.");
    });
    vi.spyOn(account, "reconfirm").mockResolvedValue(Object.assign(check(), { commit }) as never);
    vi.spyOn(account, "membersToReconfirm").mockResolvedValue([B_ID]);
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    await user.click(await screen.findByRole("button", { name: `Check again with ${B_EMAIL}` }));
    await screen.findByText(`Check with ${B_EMAIL}`);
    await typeRight(user);
    expect(await screen.findByText("The member list changed. Try again.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    w.session.dispose();
  });
});

describe("keys someone being removed put in the list (12th round, finding 14)", () => {
  const view = (teamId: string) => ({ teamId, members: [{ userId: B_ID, email: B_EMAIL, role: "member", status: "confirmed" }], invites: [], pendingRemovals: [] }) as never;

  it("the admin is told to check again, and where the member finds their code", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    vi.spyOn(account, "members").mockResolvedValue(view(teamId));
    vi.spyOn(account, "membersToReconfirm").mockResolvedValue([B_ID]);
    vi.spyOn(account, "membersInDoubt").mockReturnValue([B_ID]);
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByText(/Someone you are removing, or who has left, changed their key.*open this team's page in the web app/)).toBeTruthy();
    expect(screen.queryByText("New account key — check the safety number again")).toBeNull();
    expect(screen.getByRole("button", { name: `Check again with ${B_EMAIL}` })).toBeTruthy();
    w.session.dispose();
  });

  it("a member can show their code to an admin who asks for it", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    const teamId = await sharedTeam(w, "Ops");
    signed(account);
    Object.defineProperty(account, "rotateSignKey", { value: true });
    trustAs(account, "trusted");
    vi.spyOn(account, "reconfirmAdmins").mockResolvedValue([{ userId: B_ID, email: B_EMAIL }]);
    const show = vi.spyOn(account, "showCodeForReconfirm").mockResolvedValue(Object.assign(check(), { admin: { userId: B_ID, email: B_EMAIL } }));
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    await user.click(await screen.findByRole("button", { name: "An admin asked me to check" }));
    await user.click(await screen.findByRole("button", { name: `Show my code to ${B_EMAIL}` }));
    expect(show).toHaveBeenCalledWith(teamId, B_ID);
    await typeRight(user);
    await user.click(await screen.findByRole("button", { name: "Done" }));
    expect(screen.getByRole("button", { name: "An admin asked me to check" })).toBeTruthy();
    w.session.dispose();
  });
});

describe("Members (admin): someone in the signed list the server doesn't show", () => {
  it("warns, and removes them with a key change only when the admin says so", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    let removed = false;
    vi.spyOn(account, "hiddenMembers").mockImplementation(async () => (removed ? [] : [B_ID]));
    const confirm = vi.spyOn(account, "confirmDepartures").mockImplementation(async () => {
      removed = true;
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByText(/doesn't show 1 person in this team's signed member list/)).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Remove them and change the team key" }));
    expect(confirm).toHaveBeenCalledWith(teamId, [{ userId: B_ID, email: "" }]);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove them and change the team key" })).toBeNull());
    w.session.dispose();
  });
});

describe("Members (admin): one members answer for the rows and every check", () => {
  it("the checks and a removal get the very view on screen, and nothing asks for another", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    const view = {
      members: [
        { userId: B_ID, email: B_EMAIL, role: "member", status: "accepted" },
        { userId: "me", email: "a@example.com", role: "admin", status: "confirmed" },
      ],
      invites: [],
      pendingRemovals: [],
    } as never;
    vi.spyOn(account, "members").mockResolvedValue(view);
    const checks = (["membersToReconfirm", "departuresToConfirm", "hiddenMembers"] as const).map((c) => vi.spyOn(account, c).mockResolvedValue([]));
    const remove = vi.spyOn(account, "remove").mockResolvedValue(undefined);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    await user.click(await screen.findByRole("button", { name: `Remove ${B_EMAIL}` }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    expect(remove.mock.calls[0]![2]!.view).toBe(view);
    for (const c of checks) {
      expect(c).toHaveBeenCalled();
      for (const call of c.mock.calls) expect(call[1]).toBe(view);
    }
    w.session.dispose();
  });
});

describe("Members (admin): a check of the signed list that can't be made", () => {
  it.each(["membersAwaitingMyCheck", "membersToReconfirm", "membersToRecheckAfterHandover"] as const)("is said, not skipped: %s", async (check) => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    vi.spyOn(account, check).mockRejectedValue(new VaultError("internal", "Couldn't check the members."));
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByText("Couldn't check the members.")).toBeTruthy();
    w.session.dispose();
  });
});

describe("Members (admin): a departure the server recorded", () => {
  it("says so when it can't be checked who left", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    // Everything else answers: a server could fail just this request to keep the departure from the admin.
    vi.spyOn(account, "hiddenMembers").mockResolvedValue([]);
    vi.spyOn(account, "departuresToConfirm").mockRejectedValue(new VaultError("internal", "Couldn't check who left."));
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByText("Couldn't check who left.")).toBeTruthy();
    w.session.dispose();
  });

  it("names who left and changes the key only when the admin confirms", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    signed(account);
    const teamId = await account.createTeam("Ops");
    trustAs(account, "trusted");
    vi.spyOn(account, "members").mockResolvedValue({ members: [], invites: [], pendingRemovals: [] } as never);
    let confirmed = false;
    vi.spyOn(account, "departuresToConfirm").mockImplementation(async () => (confirmed ? [] : [{ userId: B_ID, email: B_EMAIL }]));
    const confirm = vi.spyOn(account, "confirmDepartures").mockImplementation(async () => {
      confirmed = true;
    });
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByText(B_EMAIL, { selector: "strong" })).toBeTruthy();
    expect(screen.getByText(/left the team, the server says/)).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm removal" }));
    expect(confirm).toHaveBeenCalledWith(teamId, [{ userId: B_ID, email: B_EMAIL }]);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm removal" })).toBeNull());
    w.session.dispose();
  });
});
