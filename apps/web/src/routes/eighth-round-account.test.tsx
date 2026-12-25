import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { newItemPayload } from "@vault/core";
import { USER_ID, fakeServer, installFastArgon2 } from "../test/fake-server";
import { renderAt, signedIn } from "../test/render";
import { B_ID, teamWorld, type TeamWorld } from "../test/teams";

// Security review 2026-12-25, eighth round.
const T = "0190a0a0-0000-7000-8000-00000000dead";
const x = (n: number) => "A".repeat(n);
const JUNK = `v1.${x(16)}.${x(40)}`;
const SEALED = `s1.${x(43)}.${x(16)}.${x(64)}`;
beforeEach(() => {
  installFastArgon2();
});

const plant = async (w: TeamWorld) => {
  await w.world.client(USER_ID).createTeam({ id: T, nameEnc: JUNK, wrappedTeamKey: SEALED, rosterEnc: JUNK });
  await w.session.syncAndWait();
};
const block = async (name: string) => within(await screen.findByRole("region", { name }));

describe("a team whose key doesn't open", () => {
  it.each([false, true])("is listed on the Teams page and deleted there with the password (signed lists: %s)", async (signed) => {
    const w = await teamWorld();
    Object.defineProperty(w.session.account!, "signedRosters", { value: signed });
    await plant(w);
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    const r = await block("Teams that don't open");
    expect(r.getByText(/You are an admin\. 1 member\./)).toBeTruthy();
    // No check can open it.
    expect(screen.queryByRole("button", { name: "Check with an admin" })).toBeNull();
    await user.click(r.getByRole("button", { name: "Delete team 1 that doesn't open" }));
    expect(w.world.teams.has(T)).toBe(true);
    await user.type(r.getByLabelText("Master password"), w.server.password);
    await user.click(r.getByRole("button", { name: "Delete this team" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Teams that don't open" })).toBeNull());
    expect(w.world.teams.has(T)).toBe(false);
    w.session.dispose();
  });

  it("with another admin can be left, not deleted", async () => {
    const w = await teamWorld();
    await plant(w);
    w.world.team(T).members.set(B_ID, { role: "admin", status: "confirmed", wrappedTeamKey: SEALED });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderAt(w.session, "/teams");
    const r = await block("Teams that don't open");
    expect(r.queryByRole("button", { name: /^Delete/ })).toBeNull();
    await userEvent.setup().click(r.getByRole("button", { name: "Leave team 1 that doesn't open" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Teams that don't open" })).toBeNull());
    expect([...w.world.team(T).members.keys()]).toEqual([B_ID]);
    w.session.dispose();
  });

  it("is what the refused account delete points to", async () => {
    const w = await teamWorld();
    await plant(w);
    w.world.team(T).members.set(B_ID, { role: "member", status: "accepted", wrappedTeamKey: null });
    w.server.state.lastAdmin = true;
    const user = userEvent.setup();
    renderAt(w.session, "/vault/settings");
    const r = await block("Delete account");
    await user.type(r.getByLabelText("Type your email address to confirm"), "a@example.com");
    await user.type(r.getByLabelText("Master password"), w.server.password);
    await user.click(r.getByRole("button", { name: "Delete account permanently" }));
    expect((await r.findByRole("alert")).textContent).toContain("Teams that don't open");
    w.session.dispose();
  });
});

describe("a vault of the user's own that the account's list lost", () => {
  it("opens only after a warning", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    let vaults = [{ id: T, name: "Mine", createdAt: "2026-12-01T10:00:00.000Z" }];
    vi.spyOn(account, "ownVaultsToAccept").mockImplementation(async () => vaults);
    const accept = vi.spyOn(account, "acceptOwnVault").mockImplementation(async () => void (vaults = []));
    const user = userEvent.setup();
    renderAt(w.session, "/teams");
    const r = await block("Vaults to confirm");
    await user.click(r.getByRole("button", { name: "This is my vault: Mine" }));
    expect(r.getByRole("alertdialog").textContent).toContain("Only continue if you made this vault yourself");
    await user.click(r.getByRole("button", { name: "Cancel" }));
    expect(accept).not.toHaveBeenCalled();
    await user.click(r.getByRole("button", { name: "This is my vault: Mine" }));
    await user.click(r.getByRole("button", { name: "I made this vault, open it" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Vaults to confirm" })).toBeNull());
    expect(accept).toHaveBeenCalledWith(T);
    w.session.dispose();
  });
});

describe("emptying the trash of My vault", () => {
  it("asks again when something came into it meanwhile, with the new count", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const vault = session.account!.personal;
    const [bank, old] = [await vault.saveItem(null, newItemPayload({ name: "Bank" }), null), await vault.saveItem(null, newItemPayload({ name: "Old" }), null)];
    await session.syncAndWait();
    const st = server.state;
    const trash = (id: string) => st.items.set(id, { ...st.items.get(id)!, deletedAt: new Date().toISOString(), revision: ++st.revision });
    trash(old);
    await session.syncAndWait();
    const user = userEvent.setup();
    renderAt(session, "/vault/trash");
    const r = await block("Empty trash");
    expect(r.getByText(/1 item or folder/)).toBeTruthy();
    // A stolen session, which this device hears of only once the button is pressed.
    trash(bank);
    await user.type(r.getByLabelText("Master password"), server.password);
    await user.click(r.getByRole("button", { name: "Empty trash" }));
    expect((await r.findByRole("alert")).textContent).toContain("now holds 2 items and folders");
    expect([...st.items.keys()].sort()).toEqual([bank, old].sort());
    await user.click(r.getByRole("button", { name: "Empty trash" }));
    await waitFor(() => expect(st.items.size).toBe(0));
    session.dispose();
  });
});
