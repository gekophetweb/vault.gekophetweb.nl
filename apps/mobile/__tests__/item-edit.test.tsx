import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import * as ImagePicker from "expo-image-picker";
import * as Clipboard from "expo-clipboard";

import ItemEditScreen from "../app/item/edit";
import { FakeSession, fakeRow } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

// Jest cannot load @vault/core: the two functions of it the form uses are small stand-ins (the real ones are
// covered by src/item-form.test.ts, which runs the form logic against the real parser).
jest.mock("@vault/core", () => ({
  parseTotpInput: (s: string) => {
    const m = /^otpauth:\/\/totp\/(?:([^:?]*):)?([^?]*)\?/i.exec(s);
    if (m) return { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30, ...(m[1] ? { issuer: m[1] } : {}), ...(m[2] ? { label: m[2] } : {}) };
    if (/^[A-Z2-7 ]+$/i.test(s)) return { secret: s.toUpperCase(), algorithm: "SHA1", digits: 6, period: 30 };
    throw new Error("bad");
  },
  toOtpauthUri: (c: { secret: string }) => `otpauth://totp/?secret=${c.secret}`,
  newItemPayload: (x: unknown) => x,
}));
const mockBack = jest.fn();
const mockPush = jest.fn();
const mockParams: { id?: string; vault?: string } = {};
jest.mock("expo-router", () => ({ useRouter: () => ({ back: mockBack, push: mockPush }), useLocalSearchParams: () => mockParams }));
jest.mock("expo-image-picker", () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock("expo-camera", () => ({ scanFromURLAsync: jest.fn(), CameraView: () => null, useCameraPermissions: jest.fn() }));
jest.mock("expo-clipboard", () => ({ getStringAsync: jest.fn() }));
const mockRemove = jest.fn(async () => {});
jest.mock("../src/platform/expo-fs", () => ({ ExpoFs: jest.fn(() => ({ remove: mockRemove, documentRoot: "file:///docs" })) }));

const picker = ImagePicker.launchImageLibraryAsync as jest.Mock;
const { scanFromURLAsync } = jest.requireMock("expo-camera") as { scanFromURLAsync: jest.Mock };
const GITHUB = "otpauth://totp/GitHub:me@x.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub";

async function setup(prepare: (fake: FakeSession) => void = () => {}) {
  const fake = new FakeSession({ phase: "unlocked" });
  prepare(fake);
  const view = await render(
    <SessionProvider session={fake.asSession()}>
      <ItemEditScreen />
    </SessionProvider>,
  );
  return { fake, ...view };
}

beforeEach(() => {
  for (const k of Object.keys(mockParams)) delete mockParams[k as keyof typeof mockParams];
  jest.clearAllMocks();
});

describe("adding an item", () => {
  it("saves what was typed into the chosen vault and goes back", async () => {
    const { fake } = await setup((f) => {
      f.options = [{ id: "personal", name: "My vault", kind: "mine" }, { id: "t1", name: "Crew", kind: "team" }];
    });
    await fireEvent.changeText(screen.getByLabelText("Name"), "Mail");
    await fireEvent.changeText(screen.getByLabelText("Username"), "jan");
    await fireEvent.changeText(screen.getByLabelText("Password"), "pw");
    await fireEvent.press(screen.getByRole("button", { name: "Vault: Team: Crew" }));
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.saveItem).toHaveBeenCalledTimes(1));
    expect(fake.saveItem.mock.calls[0]).toEqual([expect.objectContaining({ name: "Mail", username: "jan", password: "pw", vault: "t1", totp: "" }), undefined]);
    expect(mockBack).toHaveBeenCalled();
  });

  it("picks the folder from a dropdown, subfolders included", async () => {
    const { fake } = await setup((f) => {
      f.folderData = [
        { id: "top", name: "Work", parentId: null, vault: "personal" },
        { id: "sub", name: "Projects", parentId: "top", vault: "personal" },
      ];
    });
    // One button for the folder, not one per folder.
    expect(screen.queryByRole("button", { name: "Projects" })).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Folder: No folder" }));
    await fireEvent.press(screen.getByRole("button", { name: "Projects" }));
    expect(screen.getByRole("button", { name: "Folder: Projects" })).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText("Name"), "Mail");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.saveItem).toHaveBeenCalledTimes(1));
    expect(fake.saveItem.mock.calls[0]![0].folderId).toBe("sub");
  });

  it("takes several lines of notes", async () => {
    const { fake } = await setup();
    const notes = screen.getByLabelText("Notes");
    expect(notes.props.multiline).toBe(true);
    await fireEvent.changeText(screen.getByLabelText("Name"), "X");
    await fireEvent.changeText(notes, "line one\nline two");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.saveItem).toHaveBeenCalled());
    expect(fake.saveItem.mock.calls[0]![0].notes).toBe("line one\nline two");
  });

  it("starts in the vault chosen in the list, or personal when that one cannot be written to", async () => {
    const { fake } = await setup((f) => {
      f.set({ vaultChoice: "gone-team" });
    });
    await fireEvent.changeText(screen.getByLabelText("Name"), "X");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.saveItem).toHaveBeenCalled());
    expect(fake.saveItem.mock.calls[0]![0].vault).toBe("personal");
  });

  it("will not save without a name, or with a 2FA secret that cannot be read", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("Give the item a name.")).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText("Name"), "X");
    await fireEvent.changeText(screen.getByLabelText("Two-factor secret or link"), "not a secret!");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("This is not a valid 2FA secret or setup link")).toBeTruthy();
    expect(fake.saveItem).not.toHaveBeenCalled();
  });

  it("shows why a save failed and stays on the form", async () => {
    const { fake } = await setup();
    fake.saveItem.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "network" }));
    await fireEvent.changeText(screen.getByLabelText("Name"), "X");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Can't reach the server")).toBeTruthy();
    expect(mockBack).not.toHaveBeenCalled();
  });

  it("a pasted otpauth link fills the name and username", async () => {
    (Clipboard.getStringAsync as jest.Mock).mockResolvedValue(GITHUB);
    await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Paste" }));
    await waitFor(() => expect(screen.getByLabelText("Name").props.value).toBe("GitHub"));
    expect(screen.getByLabelText("Username").props.value).toBe("me@x.com");
    expect(screen.getByLabelText("Two-factor secret or link").props.value).toBe(GITHUB);
  });

  it("a pasted text that is no secret says so", async () => {
    (Clipboard.getStringAsync as jest.Mock).mockResolvedValue("hello world!");
    await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Paste" }));
    expect(await screen.findByText("This is not a valid 2FA secret or setup link")).toBeTruthy();
  });

  it("opens the camera screen", async () => {
    await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Scan QR code" }));
    expect(mockPush).toHaveBeenCalledWith("/scan");
  });
});

describe("websites", () => {
  it("saves the match rule chosen for each website, and a new website starts as Same host", async () => {
    const { fake } = await setup();
    await fireEvent.changeText(screen.getByLabelText("Name"), "Mail");
    await fireEvent.press(screen.getByRole("button", { name: "Add website" }));
    await fireEvent.changeText(screen.getByLabelText("Website 1"), "https://mail.example");
    expect(screen.getByRole("button", { name: "Match rule 1: Same host" }).props.accessibilityState.selected).toBe(true);
    await fireEvent.press(screen.getByRole("button", { name: "Match rule 1: Exact address" }));
    await fireEvent.press(screen.getByRole("button", { name: "Add website" }));
    await fireEvent.changeText(screen.getByLabelText("Website 2"), "https://other.example");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.saveItem).toHaveBeenCalled());
    expect(fake.saveItem.mock.calls[0]![0].urls).toEqual([
      { url: "https://mail.example", match: "exact" },
      { url: "https://other.example", match: "host" },
    ]);
  });

  it("changes the rule of an existing website when editing", async () => {
    Object.assign(mockParams, { id: "m", vault: "personal" });
    const row = fakeRow("m", { name: "Mail", urls: ["https://mail.example"] });
    const { fake } = await setup((f) => {
      f.rowData = [row];
    });
    await fireEvent.press(screen.getByRole("button", { name: "Match rule 1: Never" }));
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.saveItem).toHaveBeenCalled());
    expect(fake.saveItem.mock.calls[0]![0].urls).toEqual([{ url: "https://mail.example", match: "never" }]);
  });
});

describe("Pick a picture", () => {
  it("holds the auto-lock while the picker is open and releases it after, taking the code from the picture", async () => {
    let finish: (v: unknown) => void = () => {};
    picker.mockReturnValue(new Promise((r) => (finish = r)));
    scanFromURLAsync.mockResolvedValue([{ data: GITHUB }]);
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Pick a picture" }));
    expect(fake.holdForSystemUi).toHaveBeenCalledTimes(1);
    expect(fake.release).not.toHaveBeenCalled();
    await act(async () => finish({ canceled: false, assets: [{ uri: "file:///cache/qr.png" }] }));
    await waitFor(() => expect(screen.getByLabelText("Name").props.value).toBe("GitHub"));
    expect(fake.release).toHaveBeenCalledTimes(1);
    expect(scanFromURLAsync).toHaveBeenCalledWith("file:///cache/qr.png", ["qr"]);
    // The picker's copy of the picture does not stay in the cache.
    expect(mockRemove).toHaveBeenCalledWith("file:///cache/qr.png");
  });

  it("releases the hold when the picker is cancelled, and changes nothing", async () => {
    picker.mockResolvedValue({ canceled: true, assets: null });
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Pick a picture" }));
    await waitFor(() => expect(fake.release).toHaveBeenCalledTimes(1));
    expect(scanFromURLAsync).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Name").props.value).toBe("");
  });

  it("releases the hold when the picker fails", async () => {
    picker.mockRejectedValue(new Error("no activity"));
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Pick a picture" }));
    await waitFor(() => expect(fake.release).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("No QR code was found in that picture.")).toBeTruthy();
  });

  it("says when the picture has no QR code, or a QR code that is no 2FA code", async () => {
    picker.mockResolvedValue({ canceled: false, assets: [{ uri: "file:///cache/a.png" }] });
    scanFromURLAsync.mockResolvedValueOnce([]);
    await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Pick a picture" }));
    expect(await screen.findByText("No QR code was found in that picture.")).toBeTruthy();
    scanFromURLAsync.mockResolvedValueOnce([{ data: "https://example.com" }]);
    await fireEvent.press(screen.getByRole("button", { name: "Pick a picture" }));
    expect(await screen.findByText("This QR code is not a 2FA setup code")).toBeTruthy();
    expect(screen.getByLabelText("Two-factor secret or link").props.value).toBe("");
  });
});

describe("editing an item", () => {
  const row = fakeRow("m", { name: "Mail", username: "jan", password: "old", totp: true, fields: [{ name: "PIN", value: "1", hidden: true }] }, { revision: 7, version: "v-7", folderId: "f1" });

  it("opens with the item's values and saves with the revision and version it started from", async () => {
    Object.assign(mockParams, { id: "m", vault: "personal" });
    const { fake } = await setup((f) => {
      f.rowData = [row];
      f.folderData = [{ id: "f1", name: "Work", parentId: null, vault: "personal" }];
    });
    expect(screen.getByLabelText("Name").props.value).toBe("Mail");
    expect(screen.getByLabelText("Two-factor secret or link").props.value).toBe("otpauth://totp/?secret=GEZDGNBVGY3TQOJQ");
    // A sync lands a newer version while the form is open: the save still names the one it started from.
    fake.rowData = [{ ...row, revision: 8, version: "v-8" }];
    await act(async () => fake.changed());
    await fireEvent.changeText(screen.getByLabelText("Password"), "new");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.saveItem).toHaveBeenCalledTimes(1));
    expect(fake.saveItem).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Mail", password: "new", folderId: "f1", vault: "personal" }),
      row,
    );
  });

  it("says so and disables Save when the item disappears while the form is open", async () => {
    Object.assign(mockParams, { id: "m", vault: "personal" });
    const { fake } = await setup((f) => {
      f.rowData = [row];
    });
    expect(screen.queryByText("This item was removed or is unavailable.")).toBeNull();
    fake.rowData = [];
    await act(async () => fake.changed());
    expect(screen.getByText("This item was removed or is unavailable.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" }).props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    expect(fake.saveItem).not.toHaveBeenCalled();
  });

  it("says when the item is gone", async () => {
    Object.assign(mockParams, { id: "nope", vault: "personal" });
    await setup();
    expect(screen.getByText("This item no longer exists.")).toBeTruthy();
  });
});

describe("which vault an edited item is in (security review 2026-12-23, fourth round)", () => {
  it.each([
    ["Team: My vault", true],
    ["My vault", false],
  ])("%s", async (vaultName, team) => {
    Object.assign(mockParams, { id: "m", vault: "v1" });
    await setup((f) => {
      f.rowData = [fakeRow("m", { name: "Bank" }, { vault: "v1", vaultName, team })];
    });
    expect(screen.getByText(vaultName)).toBeTruthy();
    expect(screen.queryByText("Everyone in this team can see it.") !== null).toBe(team);
  });
});
