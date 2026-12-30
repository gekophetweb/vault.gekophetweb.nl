import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@vault/api-client";
import { newItemPayload } from "@vault/core";
import { USER_ID, installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { B_EMAIL, sharedTeam, teamItem, teamWorld } from "../test/teams";

beforeEach(() => {
  installFastArgon2();
});

const MOVE_WARNING =
  "This item will belong to the team. You can copy it back to your vault later, but you can't take it out of the team. Its password history isn't shared with the team: it is deleted.";
const MOVE_WARNING_VAULT =
  "This item will belong to the vault. You can copy it back to My vault later, but you can't move it back.";

describe("teams page", () => {
  it("shows an invite with the inviter's email; accepting it waits for an admin to confirm", async () => {
    const w = await teamWorld();
    const teamId = await w.b.createTeam("Ops");
    await w.b.invite(teamId, "a@example.com");
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    expect(
      await screen.findByText(`${B_EMAIL} invited you to a team. You'll see its name once an admin confirms you.`),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Accept" }));
    expect(await screen.findByText("Waiting for an admin to confirm you")).toBeTruthy();
    expect(w.world.team(teamId).members.get(USER_ID)?.status).toBe("accepted");
    // Not in the switcher yet.
    expect(w.session.account!.teams()).toEqual([]);
    w.session.dispose();
  });

  it("declining an invite removes it", async () => {
    const w = await teamWorld();
    const teamId = await w.b.createTeam("Ops");
    await w.b.invite(teamId, "a@example.com");
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    await user.click(await screen.findByRole("button", { name: "Decline" }));
    await waitFor(() => expect(screen.queryByText(/invited you to a team/)).toBeNull());
    expect(w.world.invites).toEqual([]);
    w.session.dispose();
  });

  it("lists my confirmed teams and creates a new one (the server never sees its name)", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops");
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    const mine = within(await screen.findByRole("region", { name: "Your teams" }));
    expect(mine.getByText("Ops")).toBeTruthy();
    await user.type(screen.getByLabelText("Team name"), "Finance");
    await user.click(screen.getByRole("button", { name: "Create team" }));
    expect(await screen.findByRole("heading", { name: /^\(since .*\) Finance$/ })).toBeTruthy();
    const created = w.session.account!.teams().find((t) => t.name === "Finance")!;
    expect(created.role).toBe("admin");
    expect(w.world.team(created.id).nameEnc).not.toContain("Finance");
    w.session.dispose();
  });
});

describe("personal vaults and the limit", () => {
  it("the Teams page hides personal vaults", async () => {
    const w = await teamWorld();
    await w.session.account!.createVault("Hobby");
    await w.session.account!.createTeam("Ops");
    renderAt(w.session, "/teams");
    const mine = within(await screen.findByRole("region", { name: "Your teams" }));
    expect(mine.getByText("Ops")).toBeTruthy();
    expect(within(screen.getByRole("main")).queryByText("Hobby")).toBeNull();
    w.session.dispose();
  });

  it("the limit error shows the limit message", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "createTeam").mockRejectedValue(new ApiError("limit", "Team limit reached", 400));
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    await user.type(await screen.findByLabelText("Team name"), "Finance");
    await user.click(screen.getByRole("button", { name: "Create team" }));
    expect((await screen.findByRole("alert")).textContent).toBe("You've reached the limit of 20 teams and vaults.");
    w.session.dispose();
  });
});

describe("teams added without an invite accepted here", () => {
  /** B's team, with the signed-in user made a confirmed member without this device seeing an invite. */
  async function strangerTeam(w: Awaited<ReturnType<typeof teamWorld>>): Promise<string> {
    const id = await w.b.createTeam("Stranger");
    w.world.team(id).members.set(USER_ID, { role: "member", status: "accepted", wrappedTeamKey: null });
    await (await w.b.confirm(id, USER_ID)).commit();
    await w.session.syncAndWait();
    return id;
  }

  it("are listed apart, with an acknowledge button, and join the user's teams once acknowledged", async () => {
    const w = await teamWorld();
    const id = await strangerTeam(w);
    expect(w.session.account!.team(id)!.unverified).toBe(true);
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    const odd = within(await screen.findByRole("region", { name: "Added without an invite you accepted" }));
    expect(odd.getByText("Stranger")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Your teams" })).queryByText("Stranger")).toBeNull();
    await user.click(odd.getByRole("button", { name: "I know this team" }));
    expect(await within(screen.getByRole("region", { name: "Your teams" })).findByText("Stranger")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Added without an invite you accepted" })).toBeNull();
    expect(w.session.account!.team(id)!.unverified).toBe(false);
    w.session.dispose();
  });

  it("are no move target and no space until acknowledged", async () => {
    const w = await teamWorld();
    const id = await strangerTeam(w);
    const item = await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Wifi" }), null);
    await w.session.syncAndWait();
    const first = renderAt(w.session, `/vault/item/${item}`);
    await screen.findByDisplayValue("Wifi");
    expect(screen.queryByRole("button", { name: "Move to team…" })).toBeNull();
    first.unmount();
    await w.session.account!.acknowledgeTeam(id);
    renderAt(w.session, `/vault/item/${item}`);
    await screen.findByDisplayValue("Wifi");
    expect(screen.getByRole("button", { name: "Move to team…" })).toBeTruthy();
    w.session.dispose();
  });
});

describe("teams this device was dropped from", () => {
  it("a genuine re-invite after a removal waits for the user to say they know the team, then opens", async () => {
    const w = await teamWorld();
    const id = await sharedTeam(w, "Ops");
    await teamItem(w, id, "Router");
    await w.b.remove(id, USER_ID);
    await w.session.syncAndWait();
    expect(w.session.account!.team(id)).toBeUndefined();
    await w.b.invite(id, "a@example.com");
    const account = w.session.account!;
    await account.acceptInvite((await account.invites()).find((i) => i.teamId === id)!.id);
    await (await w.b.confirm(id, USER_ID)).commit();
    await w.session.syncAndWait();
    expect(account.team(id)).toBeUndefined();
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    const back = within(await screen.findByRole("region", { name: "Teams you were in before" }));
    await user.click(back.getByRole("button", { name: "I know this team" }));
    expect(await within(screen.getByRole("region", { name: "Your teams" })).findByText("Ops")).toBeTruthy();
    await waitFor(() => expect(account.team(id)!.vault.items().map((i) => i.payload.name)).toEqual(["Router"]));
    w.session.dispose();
  });
});

describe("teams whose key doesn't match the anchor", () => {
  const WARNING = "This team's key doesn't match the one your account trusts.";
  const RESET_WARNING =
    "Only do this if you're sure the team is genuine: this device will accept the next key the server offers and trust it from then on. Changes to this team on this device that haven't synced yet are discarded.";
  const HELD_RESET_WARNING =
    "Only do this if you're sure the key on this device is the right one: your account will trust it from then on, and your devices that hold a different key close this team. This device keeps its key and its copy of the team; it takes no key from the server. If you aren't sure, don't reset here. A key that's wrong can't open the items your team already had: if your other device shows them, that one has the right key.";

  it("shows the warning and the reset block", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "mismatchedTeamDetails").mockReturnValue([{ id: "t9", name: null, role: "member", memberCount: 3, canCheckAgain: false, heldKeyMismatch: false }]);
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams with a key you don't trust" }));
    expect(block.getByText(WARNING)).toBeTruthy();
    expect(block.getByText(RESET_WARNING)).toBeTruthy();
    expect(block.getByText("A team (name hidden until its key is trusted)")).toBeTruthy();
    expect(block.queryByText("A team you were in before")).toBeNull();
    expect(block.getByRole("button", { name: "Reset trusted key" })).toBeTruthy();
    w.session.dispose();
  });

  it("names a team whose key this device still holds; nameless ones show their role and member count", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "mismatchedTeamDetails").mockReturnValue([
      { id: "t1", name: "Ops", role: "admin", memberCount: 4, canCheckAgain: false, heldKeyMismatch: true },
      { id: "t2", name: null, role: "admin", memberCount: 2, canCheckAgain: false, heldKeyMismatch: false },
      { id: "t3", name: null, role: "member", memberCount: 1, canCheckAgain: false, heldKeyMismatch: false },
    ]);
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams with a key you don't trust" }));
    expect(block.getByText("Ops")).toBeTruthy();
    expect(block.getAllByText("A team (name hidden until its key is trusted)")).toHaveLength(2);
    expect(block.getByText("Admin · 2 members")).toBeTruthy();
    expect(block.getByText("Member · 1 member")).toBeTruthy();
    expect(block.getAllByRole("button", { name: "Reset trusted key" })).toHaveLength(3);
    w.session.dispose();
  });

  it("shows nothing without a mismatched team", async () => {
    const w = await teamWorld();
    renderAt(w.session, "/teams");
    await screen.findByRole("region", { name: "Your teams" });
    expect(screen.queryByText(WARNING)).toBeNull();
    w.session.dispose();
  });

  it("reset asks for the master password, then calls resetTeamAnchor", async () => {
    const w = await teamWorld();
    const reset = vi.spyOn(w.session.account!, "resetTeamAnchor").mockResolvedValue(undefined);
    vi.spyOn(w.session.account!, "mismatchedTeamDetails").mockReturnValue([{ id: "t9", name: null, role: "member", memberCount: 3, canCheckAgain: false, heldKeyMismatch: false }]);
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams with a key you don't trust" }));
    await user.type(block.getByLabelText("Master password"), "not the password");
    await user.click(block.getByRole("button", { name: "Reset trusted key" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(reset).not.toHaveBeenCalled();
    await user.clear(block.getByLabelText("Master password"));
    await user.type(block.getByLabelText("Master password"), w.server.password);
    await user.click(block.getByRole("button", { name: "Reset trusted key" }));
    await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
    expect(reset).toHaveBeenCalledWith("t9");
    w.session.dispose();
  });

  const CHECK_EXPLANATION =
    "This device drops its copy of the team and waits for the key your account trusts. Changes to this team on this device that haven't synced yet are discarded.";

  const CHECK_CAUTION =
    "If you believe this device has the right key, don't check again here: checking again takes the key your account now trusts.";

  it("offers only Check again on this device when canCheckAgain, with no password and no reset", async () => {
    const w = await teamWorld();
    const check = vi.spyOn(w.session.account!, "checkTeamAgain").mockResolvedValue(undefined);
    vi.spyOn(w.session.account!, "mismatchedTeamDetails").mockReturnValue([{ id: "t9", name: null, role: "member", memberCount: 3, canCheckAgain: true, heldKeyMismatch: true }]);
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams with a key you don't trust" }));
    const button = block.getByRole("button", { name: "Check again on this device" });
    expect(block.getByText(CHECK_EXPLANATION)).toBeTruthy();
    expect(block.getByText(CHECK_CAUTION)).toBeTruthy();
    // This device took its key after the anchor: its key is the suspect, so it can't be made the trusted one here.
    expect(block.queryByRole("button", { name: "Reset trusted key" })).toBeNull();
    expect(block.queryByLabelText("Master password")).toBeNull();
    expect(block.queryByText(HELD_RESET_WARNING)).toBeNull();
    await user.click(button);
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(check).toHaveBeenCalledWith("t9");
    w.session.dispose();
  });

  const OTHER_DEVICE_RESET =
    "Another of your devices trusts a different key for this team. If this device has the right key, reset the trusted key here.";

  it("a held key that can't be checked again: the reset block keeps its copy and says another device trusts a different key", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "mismatchedTeamDetails").mockReturnValue([
      { id: "t9", name: "Ops", role: "member", memberCount: 3, canCheckAgain: false, heldKeyMismatch: true },
    ]);
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams with a key you don't trust" }));
    expect(block.getByText(OTHER_DEVICE_RESET)).toBeTruthy();
    // The reset keeps this device's key: it no longer says it accepts the next key the server offers.
    expect(block.getByText(HELD_RESET_WARNING)).toBeTruthy();
    expect(block.queryByText(RESET_WARNING)).toBeNull();
    expect(block.queryByText(/next key the server offers/)).toBeNull();
    expect(block.getByRole("button", { name: "Reset trusted key" })).toBeTruthy();
    expect(block.queryByRole("button", { name: "Check again on this device" })).toBeNull();
    w.session.dispose();
  });

  it("no other-device copy when check again is offered, or when this device holds no key", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "mismatchedTeamDetails").mockReturnValue([
      { id: "t8", name: "Ops", role: "member", memberCount: 3, canCheckAgain: true, heldKeyMismatch: true },
      { id: "t9", name: null, role: "member", memberCount: 3, canCheckAgain: false, heldKeyMismatch: false },
    ]);
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams with a key you don't trust" }));
    // Only the team without a key here gets a reset (t8 gets check again), and it takes the server's next key.
    expect(block.getAllByRole("button", { name: "Reset trusted key" })).toHaveLength(1);
    expect(block.queryByText(OTHER_DEVICE_RESET)).toBeNull();
    expect(block.queryByText(HELD_RESET_WARNING)).toBeNull();
    expect(block.getAllByText(RESET_WARNING)).toHaveLength(1);
    w.session.dispose();
  });

  it("an open team whose anchors disagreed shows the warning about the other device in Your teams", async () => {
    const w = await teamWorld();
    const id = await sharedTeam(w, "Ops");
    const account = w.session.account!;
    const teams = account.teams.bind(account);
    const message = "Another of your devices trusts a different key for this team. Check that device.";
    // Stable until the account's own view changes (useSyncExternalStore needs that).
    let seen: ReturnType<typeof teams> | null = null;
    let warned: ReturnType<typeof teams> = [];
    vi.spyOn(account, "teams").mockImplementation(() => {
      const now = teams();
      if (now !== seen) {
        seen = now;
        warned = now.map((t) => (t.id === id ? { ...t, lastError: { code: "team_key_untrusted", message, at: "2026-12-10T00:00:00.000Z" } } : t));
      }
      return warned;
    });
    renderAt(w.session, "/teams");
    const mine = within(await screen.findByRole("region", { name: "Your teams" }));
    expect(await mine.findByText(message)).toBeTruthy();
    w.session.dispose();
  });

  it.each(["the vault", "a new item", "import"])("a team with an untrusted key shows its warning on %s, and only for that team", async (page) => {
    const w = await teamWorld();
    const id = await sharedTeam(w, "Ops");
    const account = w.session.account!;
    const teams = account.teams.bind(account);
    const message = "Don't save anything here until an admin has checked your new key with you.";
    let seen: ReturnType<typeof teams> | null = null;
    let warned: ReturnType<typeof teams> = [];
    vi.spyOn(account, "teams").mockImplementation(() => {
      const now = teams();
      if (now !== seen) {
        seen = now;
        warned = now.map((t) => (t.id === id ? { ...t, lastError: { code: "team_key_untrusted", message, at: "2026-12-10T00:00:00.000Z" } } : t));
      }
      return warned;
    });
    const path = { "the vault": "/vault", "a new item": "/vault/new", import: "/vault/import" }[page]!;
    const view = renderAt(w.session, `${path}?space=${id}`);
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((x) => x.textContent === `Team: Ops: ${message}`)).toBe(true);
    expect(screen.getByText("Problem with your teams")).toBeTruthy();
    expect(screen.queryByText("Synced")).toBeNull();
    view.unmount();
    renderAt(w.session, path);
    await screen.findByText("Synced");
    expect(screen.queryByText(`Team: Ops: ${message}`)).toBeNull();
    w.session.dispose();
  });

  it.each([
    ["My vault", "/vault"],
    ["All items", "/vault?space=all"],
    ["import", "/vault/import"],
  ])("a team that got an older copy back says so on %s, also while a sync error shows", async (_, path) => {
    const w = await teamWorld();
    const id = await sharedTeam(w, "Ops");
    const vault = w.session.account!.teams().find((t) => t.id === id)!.vault;
    const at = "2026-12-23T00:00:00.000Z";
    const status = {
      ...vault.status(),
      lastError: { code: "internal", message: "Server error", at },
      warning: { code: "older_copy_returned", message: "The server brought back an older version.", at },
    };
    vi.spyOn(vault, "status").mockImplementation(() => status);
    renderAt(w.session, path);
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((x) => x.textContent === "Team: Ops: The server brought back an older version.")).toBe(true);
    expect(screen.queryByText("Synced")).toBeNull();
    w.session.dispose();
  });

  it("offers no Check again when canCheckAgain is false", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "mismatchedTeamDetails").mockReturnValue([{ id: "t9", name: null, role: "member", memberCount: 3, canCheckAgain: false, heldKeyMismatch: false }]);
    renderAt(w.session, "/teams");
    const block = within(await screen.findByRole("region", { name: "Teams with a key you don't trust" }));
    expect(block.queryByRole("button", { name: "Check again on this device" })).toBeNull();
    expect(block.queryByText(CHECK_EXPLANATION)).toBeNull();
    w.session.dispose();
  });
});

describe("item actions", () => {
  it("a personal item offers Move to team… with the warning, and moves it", async () => {
    const w = await teamWorld();
    const ops = await sharedTeam(w, "Ops");
    const id = await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Wifi", password: "pw" }), null);
    await w.session.syncAndWait();
    const user = userEvent.setup();
    renderAt(w.session, `/vault/item/${id}`);
    await screen.findByDisplayValue("Wifi");
    expect(screen.queryByRole("button", { name: "Copy to my vault" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Move to team…" }));
    expect(screen.getByText(MOVE_WARNING)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Team"), "Team: Ops");
    await user.click(screen.getByRole("button", { name: "Move to team" }));
    await waitFor(() => expect(w.session.account!.team(ops)!.vault.items().map((i) => i.id)).toEqual([id]));
    await waitFor(() => expect(w.session.account!.personal.items().map((i) => i.id)).not.toContain(id));
    // The editor now shows the item in the team, which offers no way out.
    expect(await screen.findByRole("button", { name: "Copy to my vault" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Move to team…" })).toBeNull();
    w.session.dispose();
  });

  it("with only personal vaults, a personal item offers Move to vault… with vault wording", async () => {
    const w = await teamWorld();
    const hobby = await w.session.account!.createVault("Hobby");
    const id = await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Wifi", password: "pw" }), null);
    await w.session.syncAndWait();
    const user = userEvent.setup();
    renderAt(w.session, `/vault/item/${id}`);
    await screen.findByDisplayValue("Wifi");
    expect(screen.queryByRole("button", { name: "Move to team…" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Move to vault…" }));
    expect(screen.getByRole("heading", { name: "Move to a vault" })).toBeTruthy();
    expect(screen.getByText(MOVE_WARNING_VAULT)).toBeTruthy();
    expect(screen.queryByText(MOVE_WARNING)).toBeNull();
    expect(screen.getByLabelText("Folder")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Move to vault" }));
    await waitFor(() => expect(w.session.account!.team(hobby)!.vault.items().map((i) => i.id)).toEqual([id]));
    w.session.dispose();
  });

  it("with vaults and teams, the move warning follows the chosen target", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops");
    await w.session.account!.createVault("Hobby");
    const id = await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Wifi", password: "pw" }), null);
    await w.session.syncAndWait();
    const user = userEvent.setup();
    renderAt(w.session, `/vault/item/${id}`);
    await screen.findByDisplayValue("Wifi");
    await user.click(screen.getByRole("button", { name: "Move to vault or team…" }));
    const target = screen.getByLabelText("Vault or team");
    await user.selectOptions(target, "Hobby");
    expect(screen.getByText(MOVE_WARNING_VAULT)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move to vault" })).toBeTruthy();
    await user.selectOptions(target, "Team: Ops");
    expect(screen.getByText(MOVE_WARNING)).toBeTruthy();
    expect(screen.getByLabelText("Team folder")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move to team" })).toBeTruthy();
    w.session.dispose();
  });

  it("a team item offers Copy to my vault and no move out", async () => {
    const w = await teamWorld();
    const ops = await sharedTeam(w, "Ops");
    const id = await teamItem(w, ops, "Router", "admin");
    const user = userEvent.setup();
    renderAt(w.session, `/vault/item/${id}?space=${ops}`);
    await screen.findByDisplayValue("Router");
    expect(screen.queryByRole("button", { name: "Move to team…" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Copy to my vault" }));
    await waitFor(() =>
      expect(w.session.account!.personal.items().map((i) => i.payload.name)).toEqual(["Router"]),
    );
    expect(await screen.findByText("Copied to your vault.")).toBeTruthy();
    // The team keeps its item.
    expect(w.session.account!.team(ops)!.vault.items().map((i) => i.id)).toEqual([id]);
    w.session.dispose();
  });

  it("a double click on Copy to my vault makes one copy", async () => {
    const w = await teamWorld();
    const ops = await sharedTeam(w, "Ops");
    const id = await teamItem(w, ops, "Router", "admin");
    renderAt(w.session, `/vault/item/${id}?space=${ops}`);
    await screen.findByDisplayValue("Router");
    const copy = screen.getByRole("button", { name: "Copy to my vault" });
    fireEvent.click(copy);
    fireEvent.click(copy);
    expect(await screen.findByText("Copied to your vault.")).toBeTruthy();
    expect(w.session.account!.personal.items().map((i) => i.payload.name)).toEqual(["Router"]);
    w.session.dispose();
  });

  it("no move is offered while the user has no team", async () => {
    const w = await teamWorld();
    const id = await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Solo" }), null);
    renderAt(w.session, `/vault/item/${id}`);
    await screen.findByDisplayValue("Solo");
    expect(screen.queryByRole("button", { name: "Move to team…" })).toBeNull();
    w.session.dispose();
  });
});

describe("teams list: a team outside its allowed networks", () => {
  it("says it can only be used from approved networks", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops");
    w.world.team(teamId).ipRestricted = true;
    await w.session.syncAndWait();
    const invites = vi.spyOn(w.session.account!, "invites");
    renderAt(w.session, "/teams");
    const row = within((await screen.findByText("Ops", { selector: "strong" })).closest("li")!);
    expect(row.getByText("Only usable from approved networks. You're not on one right now.")).toBeTruthy();
    // Let the page's own load finish before the session goes, so it doesn't set state after the test.
    await waitFor(() => expect(invites).toHaveBeenCalled());
    await act(async () => {
      await Promise.allSettled(invites.mock.results.map((r) => r.value as Promise<unknown>));
    });
    w.session.dispose();
  });
});
