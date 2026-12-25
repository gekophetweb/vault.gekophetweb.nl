import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react-native";

import VaultScreen from "../app/(vault)/index";
import { FakeSession, fakeGuard, fakeRow } from "../src/test/fake-session";
import { ClipboardProvider } from "../src/ui/clipboard-context";
import { SessionProvider } from "../src/ui/session-context";

const mockPush = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ push: mockPush, back: jest.fn() }) }));

const MAIL = fakeRow("m", { name: "Mail", username: "jan", password: "pw-mail", totp: true });
const BANK = fakeRow("b", { name: "bank", username: "jan@bank.nl", password: "pw-bank", urls: ["https://login.bank.nl"] });
const ZED = fakeRow("z", { name: "Zed", favorite: true }, { vault: "team1", vaultName: "Crew" });

async function setup(opts: { rows?: typeof MAIL[]; patch?: Parameters<typeof FakeSession.prototype.set>[0] } = {}) {
  const fake = new FakeSession({ phase: "unlocked", ...opts.patch });
  fake.rowData = opts.rows ?? [BANK, ZED, MAIL];
  fake.options = [{ id: "personal", name: "My vault", kind: "mine" }, { id: "team1", name: "Crew", kind: "team" }];
  const guard = fakeGuard();
  const view = await render(
    <SessionProvider session={fake.asSession()}>
      <ClipboardProvider guard={guard as never}>
        <VaultScreen />
      </ClipboardProvider>
    </SessionProvider>,
  );
  return { fake, guard, ...view };
}

const rowNames = () => screen.getAllByTestId("item-name").map((n) => n.props.children);

beforeEach(() => mockPush.mockClear());

describe("vault list", () => {
  it("lists favourites first, then by name, without a Suggested section", async () => {
    await setup();
    expect(rowNames()).toEqual(["Zed", "bank", "Mail"]);
    expect(screen.queryByText("Suggested")).toBeNull();
  });

  it("names the vault of each row under All vaults, and not for a single vault", async () => {
    const { fake } = await setup();
    expect(screen.getAllByTestId("item-vault").map((n) => n.props.children)).toEqual(["Crew", "My vault", "My vault"]);
    await act(() => fake.set({ vaultChoice: "personal" }));
    expect(screen.queryAllByTestId("item-vault")).toHaveLength(0);
  });

  it("reads the rows of the chosen vault and again when the data changes", async () => {
    const { fake } = await setup();
    expect(fake.rows).toHaveBeenCalledWith("all");
    fake.rowData = [MAIL];
    await act(() => fake.changed());
    expect(rowNames()).toEqual(["Mail"]);
  });

  it("switching the vault calls setVaultChoice", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("radio", { name: "Crew" }));
    expect(fake.setVaultChoice).toHaveBeenCalledWith("team1");
    expect(screen.getByRole("radio", { name: "Crew" }).props.accessibilityState).toMatchObject({ checked: true });
    expect(fake.rows).toHaveBeenLastCalledWith("team1");
  });

  it("filters by the search text", async () => {
    await setup();
    await fireEvent.changeText(screen.getByLabelText("Search"), "BANK.nl");
    expect(rowNames()).toEqual(["bank"]);
    await fireEvent.changeText(screen.getByLabelText("Search"), "nothing like it");
    expect(screen.getByText("Nothing matches your search.")).toBeTruthy();
  });

  it("says so when the vault is empty", async () => {
    await setup({ rows: [] });
    expect(screen.getByText("No items yet.")).toBeTruthy();
  });

  it("filters by folder, subfolders included", async () => {
    const f = fakeRow("f", { name: "InSub" }, { folderId: "sub" });
    const { fake } = await setup({ rows: [MAIL, f] });
    fake.folderData = [
      { id: "top", name: "Work", parentId: null, vault: "personal" },
      { id: "sub", name: "Projects", parentId: "top", vault: "personal" },
    ];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "Folder: All folders" }));
    await fireEvent.press(screen.getByRole("button", { name: "Work" }));
    expect(rowNames()).toEqual(["InSub"]);
    expect(screen.getByRole("button", { name: "Folder: Work" })).toBeTruthy();
  });

  it("says which folders are a team's, whatever the team is called (security review 2026-12-24, sixth round)", async () => {
    const { fake } = await setup();
    fake.options = [{ id: "personal", name: "My vault", kind: "mine" }, { id: "team1", name: "My vault", kind: "team" }];
    fake.folderData = [
      { id: "own", name: "Work", parentId: null, vault: "personal" },
      { id: "theirs", name: "Shared", parentId: null, vault: "team1" },
    ];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "Folder: All folders" }));
    expect(within(screen.getByRole("button", { name: "Shared, Team: My vault" })).getByText("Team: My vault")).toBeTruthy();
    expect(within(screen.getByRole("button", { name: "Work, My vault" })).getByText("My vault")).toBeTruthy();
  });

  it("says so too when every folder is one team's, also aloud and on the closed button (security review 2026-12-25, seventh round)", async () => {
    const { fake } = await setup();
    fake.options = [{ id: "personal", name: "My vault", kind: "mine" }, { id: "team1", name: "My vault", kind: "team" }];
    fake.folderData = [{ id: "theirs", name: "Private", parentId: null, vault: "team1" }];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "Folder: All folders" }));
    const theirs = screen.getByRole("button", { name: "Private, Team: My vault" });
    expect(within(theirs).getByText("Team: My vault")).toBeTruthy();
    await fireEvent.press(theirs);
    expect(within(screen.getByRole("button", { name: "Folder: Private, Team: My vault" })).getByText("Folder: Private, Team: My vault")).toBeTruthy();
  });

  it("has an Add item button that opens the form", async () => {
    await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Add item" }));
    expect(mockPush).toHaveBeenCalledWith("/item/edit");
  });

  it("opens the details of a row", async () => {
    await setup();
    await fireEvent.press(screen.getByLabelText("Open Mail"));
    expect(mockPush).toHaveBeenCalledWith({ pathname: "/item/[id]", params: { id: "m", vault: "personal" } });
  });
});

describe("teams to confirm banner", () => {
  it("shows the count and opens the confirm flow, where \"I know this team\" acknowledges", async () => {
    const { fake } = await setup();
    fake.teams = [
      { id: "t2", name: "Unknown crew", rejoined: false },
      { id: "t3", name: "A team you were in before", rejoined: true },
    ];
    await act(() => fake.changed());
    expect(screen.queryByText("Unknown crew")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "2 teams need your OK on this device" }));
    expect(screen.getByText("Unknown crew")).toBeTruthy();
    expect(screen.getByText("A team you were in before")).toBeTruthy();
    await fireEvent.press(screen.getAllByRole("button", { name: "I know this team" })[0]!);
    await waitFor(() => expect(fake.acknowledgeTeam).toHaveBeenCalledWith("t2"));
  });

  it("says \"1 team needs\" for one", async () => {
    const { fake } = await setup();
    fake.teams = [{ id: "t2", name: "Unknown crew", rejoined: false }];
    await act(() => fake.changed());
    expect(screen.getByRole("button", { name: "1 team needs your OK on this device" })).toBeTruthy();
  });

  it("shows a failed acknowledge", async () => {
    const { fake } = await setup();
    fake.teams = [{ id: "t2", name: "Unknown crew", rejoined: false }];
    fake.acknowledgeTeam.mockRejectedValue(new Error("That team is not waiting for confirmation"));
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "1 team needs your OK on this device" }));
    await fireEvent.press(screen.getByRole("button", { name: "I know this team" }));
    expect(await screen.findByText("That team is not waiting for confirmation")).toBeTruthy();
  });

  const OTHER_DEVICE_RESET =
    "Another of your devices trusts a different key for this team. If this device has the right key, reset the trusted key here.";
  const RESET_COPY =
    "Only do this if you're sure the team is genuine: this device will accept the next key the server offers and trust it from then on. Changes to this team on this device that haven't synced yet are discarded.";
  const HELD_RESET_COPY =
    "Only do this if you're sure the key on this device is the right one: your account will trust it from then on, and your devices that hold a different key close this team. This device keeps its key and its copy of the team; it takes no key from the server. If you aren't sure, don't reset here. A key that's wrong can't open the items your team already had: if your other device shows them, that one has the right key.";

  it("a mismatched team shows the warning, and the reset asks for the master password first", async () => {
    const { fake } = await setup();
    fake.mismatched = [{ id: "m1", name: "A team (name hidden until its key is trusted)", hint: "Member · 3 members", canCheckAgain: false, heldKeyMismatch: false }];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "1 team needs your OK on this device" }));
    expect(screen.getByText("This team's key doesn't match the one your account trusts.")).toBeTruthy();
    expect(
      screen.getByText(
        "Only do this if you're sure the team is genuine: this device will accept the next key the server offers and trust it from then on. Changes to this team on this device that haven't synced yet are discarded.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("A team (name hidden until its key is trusted)")).toBeTruthy();
    expect(screen.getByText("Member · 3 members")).toBeTruthy();
    expect(screen.queryByText("A team you were in before")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Reset trusted key" }));
    expect(fake.resetTeamAnchor).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByLabelText("Master password"), "hunter2");
    await fireEvent.press(screen.getByRole("button", { name: "Reset trusted key" }));
    await waitFor(() => expect(fake.resetTeamAnchor).toHaveBeenCalledWith("m1", "hunter2"));
  });

  it("a mismatched team whose key this phone holds shows its name, without a hint", async () => {
    const { fake } = await setup();
    fake.mismatched = [{ id: "m1", name: "Ops", hint: null, canCheckAgain: false, heldKeyMismatch: false }];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "1 team needs your OK on this device" }));
    expect(screen.getByText("Ops")).toBeTruthy();
    expect(screen.queryByText("A team (name hidden until its key is trusted)")).toBeNull();
  });

  it("Check again on this device shows for canCheckAgain, asks for no password and calls checkTeamAgain", async () => {
    const { fake } = await setup();
    fake.mismatched = [{ id: "m1", name: "A team (name hidden until its key is trusted)", hint: "Member · 3 members", canCheckAgain: true, heldKeyMismatch: false }];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "1 team needs your OK on this device" }));
    expect(
      screen.getByText(
        "This device drops its copy of the team and waits for the key your account trusts. Changes to this team on this device that haven't synced yet are discarded.",
      ),
    ).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Check again on this device" }));
    await waitFor(() => expect(fake.checkTeamAgain).toHaveBeenCalledWith("m1"));
    expect(fake.checkTeamAgain).toHaveBeenCalledTimes(1);
  });

  it("no Check again button without canCheckAgain", async () => {
    const { fake } = await setup();
    fake.mismatched = [{ id: "m1", name: "Ops", hint: null, canCheckAgain: false, heldKeyMismatch: false }];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "1 team needs your OK on this device" }));
    expect(screen.queryByRole("button", { name: "Check again on this device" })).toBeNull();
  });

  it("a held key that can't be checked again: the reset keeps its copy and says another device trusts a different key", async () => {
    const { fake } = await setup();
    fake.mismatched = [{ id: "m1", name: "Ops", hint: null, canCheckAgain: false, heldKeyMismatch: true }];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "1 team needs your OK on this device" }));
    expect(screen.getByText(OTHER_DEVICE_RESET)).toBeTruthy();
    // The reset keeps this phone's key: it no longer says it accepts the next key the server offers.
    expect(screen.getByText(HELD_RESET_COPY)).toBeTruthy();
    expect(screen.queryByText(RESET_COPY)).toBeNull();
    expect(screen.queryByText(/next key the server offers/)).toBeNull();
    expect(screen.getByRole("button", { name: "Reset trusted key" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check again on this device" })).toBeNull();
  });

  it("no other-device copy when check again is offered, or when the phone holds no key", async () => {
    const { fake } = await setup();
    fake.mismatched = [
      { id: "m1", name: "Ops", hint: null, canCheckAgain: true, heldKeyMismatch: true },
      { id: "m2", name: "A team (name hidden until its key is trusted)", hint: "Member", canCheckAgain: false, heldKeyMismatch: false },
    ];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "2 teams need your OK on this device" }));
    // Only the team without a key here gets a reset (m1 gets check again), and it takes the server's next key.
    expect(screen.getAllByRole("button", { name: "Reset trusted key" })).toHaveLength(1);
    expect(screen.queryByText(OTHER_DEVICE_RESET)).toBeNull();
    expect(screen.queryByText(HELD_RESET_COPY)).toBeNull();
    expect(screen.getAllByText(RESET_COPY)).toHaveLength(1);
  });

  it("a key taken after the anchor (canCheckAgain) gets only Check again: no reset, no master password", async () => {
    const { fake } = await setup();
    fake.mismatched = [{ id: "m1", name: "Ops", hint: null, canCheckAgain: true, heldKeyMismatch: true }];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "1 team needs your OK on this device" }));
    expect(screen.getByRole("button", { name: "Check again on this device" })).toBeTruthy();
    expect(
      screen.getByText("If you believe this device has the right key, don't check again here: checking again takes the key your account now trusts."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reset trusted key" })).toBeNull();
    expect(screen.queryByLabelText("Master password")).toBeNull();
    expect(screen.queryByText(HELD_RESET_COPY)).toBeNull();
  });

  it("shows a failed check again", async () => {
    const { fake } = await setup();
    fake.mismatched = [{ id: "m1", name: "Ops", hint: null, canCheckAgain: true, heldKeyMismatch: false }];
    fake.checkTeamAgain.mockRejectedValue(new Error("That team's key is not in question"));
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "1 team needs your OK on this device" }));
    await fireEvent.press(screen.getByRole("button", { name: "Check again on this device" }));
    expect(await screen.findByText("That team's key is not in question")).toBeTruthy();
  });

  it("shows a failed reset (a wrong password)", async () => {
    const { fake } = await setup();
    fake.mismatched = [{ id: "m1", name: "A team (name hidden until its key is trusted)", hint: "Member · 3 members", canCheckAgain: false, heldKeyMismatch: false }];
    fake.resetTeamAnchor.mockRejectedValue(new Error("Wrong master password"));
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "1 team needs your OK on this device" }));
    await fireEvent.changeText(screen.getByLabelText("Master password"), "nope");
    await fireEvent.press(screen.getByRole("button", { name: "Reset trusted key" }));
    expect(await screen.findByText("Wrong master password")).toBeTruthy();
  });

  it("shows no banner without teams to confirm", async () => {
    await setup();
    expect(screen.queryByText(/need.* your OK/)).toBeNull();
  });
});

describe("space switcher", () => {
  it("groups personal vaults and teams under headings", async () => {
    const { fake } = await setup();
    fake.options = [
      { id: "personal", name: "My vault", kind: "mine" },
      { id: "v1", name: "Hobby", kind: "vault" },
      { id: "team1", name: "Crew", kind: "team" },
    ];
    await act(() => fake.changed());
    expect(screen.getByText("Vaults")).toBeTruthy();
    expect(screen.getByText("Teams")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Hobby" })).toBeTruthy();
  });

  it("New vault and New team open the create form", async () => {
    await setup();
    await fireEvent.press(screen.getByRole("button", { name: "New vault" }));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: "/space-new", params: { kind: "vault" } });
    await fireEvent.press(screen.getByRole("button", { name: "New team" }));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: "/space-new", params: { kind: "team" } });
  });

  it("a personal vault picked offers its settings; My vault and teams do not", async () => {
    const { fake } = await setup({ patch: { vaultChoice: "v1" } });
    fake.options = [
      { id: "personal", name: "My vault", kind: "mine" },
      { id: "v1", name: "Hobby", kind: "vault" },
      { id: "team1", name: "Crew", kind: "team" },
    ];
    await act(() => fake.changed());
    await fireEvent.press(screen.getByRole("button", { name: "Vault settings" }));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: "/space-settings", params: { id: "v1" } });
    await act(() => fake.set({ vaultChoice: "team1" }));
    expect(screen.queryByRole("button", { name: "Vault settings" })).toBeNull();
  });
});

describe("quick copy", () => {
  it("offers username, password and the 2FA code when the item has one, and copies through the guard", async () => {
    const { fake, guard } = await setup();
    await fireEvent.press(screen.getByLabelText("More for Mail"));
    expect(screen.getByRole("menuitem", { name: "Copy username" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Copy password" })).toBeTruthy();
    await fireEvent.press(screen.getByRole("menuitem", { name: "Copy 2FA code" }));
    await waitFor(() => expect(guard.copy).toHaveBeenCalledWith("123456", true));
    expect(fake.totp).toHaveBeenCalled();
    expect(await screen.findByText("2FA code copied")).toBeTruthy();

    await fireEvent.press(screen.getByLabelText("More for Mail"));
    await fireEvent.press(screen.getByRole("menuitem", { name: "Copy password" }));
    await waitFor(() => expect(guard.copy).toHaveBeenCalledWith("pw-mail", true));

    await fireEvent.press(screen.getByLabelText("More for Mail"));
    await fireEvent.press(screen.getByRole("menuitem", { name: "Copy username" }));
    await waitFor(() => expect(guard.copy).toHaveBeenCalledWith("jan", false));
  });

  it("offers no 2FA code for an item without one", async () => {
    await setup();
    await fireEvent.press(screen.getByLabelText("More for bank"));
    expect(screen.queryByRole("menuitem", { name: "Copy 2FA code" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Copy password" })).toBeTruthy();
  });

  it("offers nothing to copy for an item with no username, password or code", async () => {
    await setup({ rows: [ZED] });
    expect(screen.queryByLabelText("More for Zed")).toBeNull();
  });

  it("says when it cannot copy", async () => {
    const { guard } = await setup();
    guard.copy.mockRejectedValueOnce(new Error("no"));
    await fireEvent.press(screen.getByLabelText("More for bank"));
    await fireEvent.press(screen.getByRole("menuitem", { name: "Copy password" }));
    expect(await screen.findByText("Can't copy the password")).toBeTruthy();
  });
});

describe("sync", () => {
  it("pull to refresh syncs now", async () => {
    const { fake } = await setup();
    const list = screen.getByTestId("item-list");
    await act(async () => {
      await list.props.refreshControl.props.onRefresh();
    });
    expect(fake.syncNow).toHaveBeenCalledTimes(1);
  });

  it("shows pending, error and rejected counts, and nothing when all is well", async () => {
    const { fake } = await setup();
    expect(screen.queryByTestId("sync-status")).toBeNull();
    fake.status = { ...fake.status, pending: 1, error: null, rejected: 0, warnings: [] };
    await act(() => fake.changed());
    expect(screen.getByText(/1 change waiting to sync\./)).toBeTruthy();
    fake.status = { ...fake.status, pending: 3, error: "Can't reach the server", rejected: 2, warnings: [] };
    await act(() => fake.changed());
    expect(screen.getByText(/3 changes waiting to sync\./)).toBeTruthy();
    expect(screen.getByText(/Can't reach the server/)).toBeTruthy();
    expect(screen.getByText(/2 changes the server refused\./)).toBeTruthy();
  });

  it("shows every warning of the vaults, next to a sync error", async () => {
    const { fake } = await setup();
    fake.status = { ...fake.status, pending: 0, error: "Server error", rejected: 0, warnings: ["Ops: older", "My vault: older too"] };
    await act(() => fake.changed());
    expect(screen.getByText("Ops: older")).toBeTruthy();
    expect(screen.getByText("My vault: older too")).toBeTruthy();
    expect(screen.getByText(/Server error/)).toBeTruthy();
  });
});
