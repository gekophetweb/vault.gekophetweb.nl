import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react-native";
import { BackHandler, Keyboard, StyleSheet } from "react-native";

import VaultScreen from "../app/(vault)/index";
import { FakeSession, fakeGuard, fakeRow } from "../src/test/fake-session";
import { ClipboardProvider } from "../src/ui/clipboard-context";
import { SessionProvider } from "../src/ui/session-context";

const mockPush = jest.fn();
let mockFocused = true;
jest.mock("expo-router", () => ({ useRouter: () => ({ push: mockPush, back: jest.fn() }), useNavigation: () => ({ isFocused: () => mockFocused }) }));

jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 40, bottom: 24, left: 0, right: 0 }) }));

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

const openPicker = async () => fireEvent.press(screen.getByRole("button", { name: /^Vault: / }));

const rowNames = () => screen.getAllByTestId("item-name").map((n) => n.props.children);

beforeEach(() => mockPush.mockClear());

describe("vault list", () => {
  it("lists favourites first, then by name, without a Suggested section", async () => {
    await setup();
    expect(rowNames()).toEqual(["Zed", "bank", "Mail"]);
    expect(screen.queryByText("Suggested")).toBeNull();
  });

  // Security audit 2026-12-29, fifteenth round, finding 4: names of tens of thousands of signs, by a member of a team.
  it("draws and reads out no more than the start of a long name", async () => {
    const long = "x".repeat(40_000);
    await setup({ rows: [fakeRow("l", { name: long, username: long, password: "pw" }, { vault: "team1", vaultName: "Crew" })] });
    const short = `${"x".repeat(150)}…`;
    expect(rowNames()).toEqual([short]);
    expect(screen.getByRole("button", { name: `Open ${short}` })).toBeTruthy();
    expect(screen.getByRole("button", { name: `More for ${short}` })).toBeTruthy();
    expect([...screen.queryAllByText(/x{151}/), ...screen.queryAllByLabelText(/x{151}/)]).toHaveLength(0);
    await fireEvent.press(screen.getByRole("button", { name: `More for ${short}` }));
    expect([...screen.queryAllByText(/x{151}/), ...screen.queryAllByLabelText(/x{151}/)]).toHaveLength(0);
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
    await openPicker();
    expect(screen.getByRole("radio", { name: "All vaults" }).props.accessibilityState).toMatchObject({ checked: true });
    await fireEvent.press(screen.getByRole("radio", { name: "Crew" }));
    expect(fake.setVaultChoice).toHaveBeenCalledWith("team1");
    // The sheet closes, and the title says it is a team.
    expect(screen.queryByRole("radio", { name: "Crew" })).toBeNull();
    expect(screen.getByText("Team: Crew")).toBeTruthy();
    expect(screen.getByLabelText("Search").props.placeholder).toBe("Search Team: Crew");
    await openPicker();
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
    // The filter is on in plain sight, and one tap turns it off.
    expect(screen.getByText("Folder: Work")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Show all folders" }));
    expect(rowNames()).toEqual(["InSub", "Mail"]);
    expect(screen.getByRole("button", { name: "Folder: All folders" })).toBeTruthy();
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
    await openPicker();
    expect(screen.getByText("Vaults")).toBeTruthy();
    expect(screen.getByText("Teams")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Hobby" })).toBeTruthy();
  });

  it("New vault and New team open the create form", async () => {
    await setup();
    await openPicker();
    await fireEvent.press(screen.getByRole("button", { name: "New vault" }));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: "/space-new", params: { kind: "vault" } });
    // The sheet is gone when the form is closed again.
    expect(screen.queryByRole("button", { name: "New team" })).toBeNull();
    await openPicker();
    await fireEvent.press(screen.getByRole("button", { name: "New team" }));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: "/space-new", params: { kind: "team" } });
  });

  it("offers the settings of a personal vault; My vault and teams have none", async () => {
    const { fake } = await setup();
    fake.options = [
      { id: "personal", name: "My vault", kind: "mine" },
      { id: "v1", name: "Hobby", kind: "vault" },
      { id: "team1", name: "Crew", kind: "team" },
    ];
    await act(() => fake.changed());
    await openPicker();
    expect(screen.getAllByRole("button", { name: /^Vault settings/ })).toHaveLength(1);
    await fireEvent.press(screen.getByRole("button", { name: "Vault settings: Hobby" }));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: "/space-settings", params: { id: "v1" } });
  });

  it("keeps the sheet open and says so when the vault can't be chosen", async () => {
    const { fake } = await setup();
    fake.setVaultChoice.mockRejectedValueOnce(new Error("Can't save that"));
    await openPicker();
    await fireEvent.press(screen.getByRole("radio", { name: "Crew" }));
    expect(await screen.findByText("Can't save that")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Crew" })).toBeTruthy();
  });

  it("a chosen vault that is gone shows as All vaults", async () => {
    await setup({ patch: { vaultChoice: "gone" } });
    expect(screen.getByText("All vaults")).toBeTruthy();
    expect(screen.getByLabelText("Search").props.placeholder).toBe("Search all vaults");
  });
});

describe("searching", () => {
  const search = () => screen.getByLabelText("Search");
  const addButton = () => screen.queryByRole("button", { name: "Add item" });

  it("makes room for the results: only the search row stays", async () => {
    const { fake } = await setup();
    fake.status = { ...fake.status, warnings: ["Ops: older"] };
    await act(() => fake.changed());
    await fireEvent(search(), "focus");
    expect(screen.queryByRole("button", { name: /^Vault: / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Lock" })).toBeNull();
    expect(screen.queryByText("Ops: older")).toBeNull();
    expect(addButton()).toBeNull();
  });

  it("ends the list at the keyboard", async () => {
    const shown: ((e: unknown) => void)[] = [];
    const spy = jest.spyOn(Keyboard, "addListener").mockImplementation(((event: string, fn: (e: unknown) => void) => {
      if (/^keyboard(Did|Will)Show$|ChangeFrame$/.test(event)) shown.push(fn);
      return { remove: () => undefined };
    }) as never);
    try {
      await setup();
      const root = screen.getByTestId("vault-screen");
      await fireEvent(root, "layout", { nativeEvent: { layout: { x: 0, y: 0, width: 412, height: 915 } }, persist: () => undefined });
      await act(async () => shown.forEach((fn) => fn({ duration: 0, easing: "keyboard", endCoordinates: { screenX: 0, screenY: 615, width: 412, height: 276 } })));
      await waitFor(() => expect(StyleSheet.flatten(screen.getByTestId("vault-screen").props.style).paddingBottom).toBe(300));
    } finally {
      spy.mockRestore();
    }
  });

  it("the back arrow ends the search and shows everything again", async () => {
    await setup();
    await fireEvent(search(), "focus");
    await fireEvent.changeText(search(), "bank");
    expect(rowNames()).toEqual(["bank"]);
    await fireEvent.press(screen.getByRole("button", { name: "Stop searching" }));
    expect(rowNames()).toEqual(["Zed", "bank", "Mail"]);
    expect(addButton()).toBeTruthy();
    expect(screen.getByRole("button", { name: "Lock" })).toBeTruthy();
  });

  it("the clear button empties the search and goes on searching", async () => {
    await setup();
    await fireEvent(search(), "focus");
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
    await fireEvent.changeText(search(), "bank");
    await fireEvent.press(screen.getByRole("button", { name: "Clear search" }));
    expect(search().props.value).toBe("");
    expect(screen.getByRole("button", { name: "Stop searching" })).toBeTruthy();
  });

  it("closing the keyboard ends an empty search, and keeps one with text", async () => {
    const hidden: (() => void)[] = [];
    const spy = jest.spyOn(Keyboard, "addListener").mockImplementation(((event: string, fn: () => void) => {
      if (event === "keyboardDidHide") hidden.push(fn);
      return { remove: () => void hidden.splice(hidden.indexOf(fn), 1) };
    }) as never);
    try {
      await setup();
      await fireEvent(search(), "focus");
      await fireEvent.changeText(search(), "bank");
      await act(() => hidden.forEach((fn) => fn()));
      expect(screen.getByRole("button", { name: "Stop searching" })).toBeTruthy();
      expect(rowNames()).toEqual(["bank"]);
      await fireEvent.changeText(search(), "");
      await act(() => hidden.forEach((fn) => fn()));
      expect(screen.queryByRole("button", { name: "Stop searching" })).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("the phone's back button ends the search first, and is the system's otherwise", async () => {
    const handlers: ((e: never) => boolean | null | undefined)[] = [];
    const spy = jest.spyOn(BackHandler, "addEventListener").mockImplementation((_event, fn) => {
      handlers.push(fn);
      return { remove: () => void handlers.splice(handlers.indexOf(fn), 1) };
    });
    try {
      await setup();
      expect(handlers).toHaveLength(0);
      await fireEvent(search(), "focus");
      expect(handlers).toHaveLength(1);
      // An item opened from the results is on top: back closes that, and the search is still there.
      mockFocused = false;
      expect(handlers[0]!(undefined as never)).toBe(false);
      expect(screen.getByRole("button", { name: "Stop searching" })).toBeTruthy();
      mockFocused = true;
      await act(() => void expect(handlers[0]!(undefined as never)).toBe(true));
      expect(screen.queryByRole("button", { name: "Stop searching" })).toBeNull();
      expect(handlers).toHaveLength(0);
    } finally {
      mockFocused = true;
      spy.mockRestore();
    }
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
