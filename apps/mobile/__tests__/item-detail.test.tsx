import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { Linking } from "react-native";

import ItemScreen from "../app/item/[id]";
import { FakeSession, fakeGuard, fakeRow } from "../src/test/fake-session";
import { ClipboardProvider } from "../src/ui/clipboard-context";
import { SessionProvider } from "../src/ui/session-context";

const mockBack = jest.fn();
const mockPush = jest.fn();
const mockParams = { id: "m", vault: "personal" };
jest.mock("expo-router", () => ({ useRouter: () => ({ back: mockBack, push: mockPush }), useLocalSearchParams: () => mockParams }));

const MAIL = fakeRow(
  "m",
  {
    name: "Mail",
    username: "jan",
    password: "s3cret-pw",
    urls: ["javascript:alert(1)", "https://mail.example.nl/login"],
    totp: true,
    notes: "my notes",
    fields: [
      { name: "PIN", value: "4321", hidden: true },
      { name: "Account", value: "NL01", hidden: false },
    ],
  },
  { folderId: "f1" },
);

async function setup(rows = [MAIL], prepare: (fake: FakeSession) => void = () => {}) {
  const fake = new FakeSession({ phase: "unlocked" });
  prepare(fake);
  fake.rowData = rows;
  fake.folderData = [{ id: "f1", name: "Work", parentId: null, vault: "personal" }];
  const guard = fakeGuard();
  const view = await render(
    <SessionProvider session={fake.asSession()}>
      <ClipboardProvider guard={guard as never}>
        <ItemScreen />
      </ClipboardProvider>
    </SessionProvider>,
  );
  return { fake, guard, ...view };
}

beforeEach(() => {
  mockBack.mockClear();
  mockPush.mockClear();
  jest.spyOn(Linking, "openURL").mockResolvedValue(undefined as never).mockClear();
});
afterEach(() => jest.restoreAllMocks());

describe("item details", () => {
  it("shows the fields, the vault and the folder", async () => {
    await setup();
    expect(screen.getByText("Mail")).toBeTruthy();
    expect(screen.getByText("My vault")).toBeTruthy();
    expect(screen.getByText("Work")).toBeTruthy();
    expect(screen.getByText("jan")).toBeTruthy();
    expect(screen.getByText("my notes")).toBeTruthy();
    expect(screen.getByText("NL01")).toBeTruthy();
  });

  it("shows the folder of its own vault when another vault has one with the same id (security review 2026-12-23)", async () => {
    await setup([MAIL], (fake) => {
      fake.folders.mockImplementation((choice) =>
        [
          { id: "f1", name: "Planted", parentId: null, vault: "team1" },
          { id: "f1", name: "Real", parentId: null, vault: "personal" },
        ].filter((f) => choice === "all" || f.vault === choice),
      );
    });
    expect(screen.getByText("Real")).toBeTruthy();
    expect(screen.queryByText("Planted")).toBeNull();
  });

  it("shows the one-time code with the seconds left", async () => {
    const { fake } = await setup();
    expect(await screen.findByText("123 456")).toBeTruthy();
    expect(screen.getByText("12s")).toBeTruthy();
    expect(fake.totp).toHaveBeenCalledWith(expect.objectContaining({ secret: "GEZDGNBVGY3TQOJQ" }));
  });

  it("says when the two-factor secret is not valid", async () => {
    await setup([MAIL], (fake) => fake.totp.mockRejectedValue(new Error("bad secret")));
    expect(await screen.findByText("This two-factor secret is not valid.")).toBeTruthy();
  });

  it("has an Edit button that opens the form on this item", async () => {
    await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Edit" }));
    expect(mockPush).toHaveBeenCalledWith({ pathname: "/item/edit", params: { id: "m", vault: "personal" } });
  });

  it("hides the password until Show", async () => {
    await setup();
    expect(screen.queryByText("s3cret-pw")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Show password" }));
    expect(screen.getByText("s3cret-pw")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Hide password" }));
    expect(screen.queryByText("s3cret-pw")).toBeNull();
  });

  it("hides a hidden field too", async () => {
    await setup();
    expect(screen.queryByText("4321")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Show PIN" }));
    expect(screen.getByText("4321")).toBeTruthy();
  });

  it("copies through the guard: secret for password, code and hidden fields, not for the rest", async () => {
    const { guard } = await setup();
    await screen.findByText("123 456");
    await fireEvent.press(screen.getByRole("button", { name: "Copy password" }));
    await waitFor(() => expect(guard.copy).toHaveBeenLastCalledWith("s3cret-pw", true));
    await fireEvent.press(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(guard.copy).toHaveBeenLastCalledWith("123456", true));
    await fireEvent.press(screen.getByRole("button", { name: "Copy PIN" }));
    await waitFor(() => expect(guard.copy).toHaveBeenLastCalledWith("4321", true));
    await fireEvent.press(screen.getByRole("button", { name: "Copy username" }));
    await waitFor(() => expect(guard.copy).toHaveBeenLastCalledWith("jan", false));
    await fireEvent.press(screen.getByRole("button", { name: "Copy Account" }));
    await waitFor(() => expect(guard.copy).toHaveBeenLastCalledWith("NL01", false));
  });

  it("shows Copied after a copy and Can't copy after a failure", async () => {
    const { guard } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Copy username" }));
    expect(await screen.findByText("Copied")).toBeTruthy();
    guard.copy.mockRejectedValueOnce(new Error("no"));
    await fireEvent.press(screen.getByRole("button", { name: "Copy Account" }));
    expect(await screen.findByText("Can't copy")).toBeTruthy();
  });

  it("offers Open for the first address", async () => {
    await setup([fakeRow("m", { name: "Mail", urls: ["https://mail.example.nl/login", "https://other.example"] })]);
    await fireEvent.press(screen.getByRole("button", { name: "Open" }));
    expect(Linking.openURL).toHaveBeenCalledWith("https://mail.example.nl/login");
  });

  it("offers no Open when the first address can't be opened, whatever comes after it (security review 2026-12-23)", async () => {
    await setup([fakeRow("m", { name: "Bank", urls: ["https://x@bank.example", "https://evil.example/login"] })]);
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
  });

  it("shows the host Open goes to (security review 2026-12-25, seventh round)", async () => {
    await setup([fakeRow("m", { name: "Bank", urls: ["https://evil.example:8443/https://bank.example"] })]);
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(screen.getByText("Opens evil.example")).toBeTruthy();
  });

  it("offers no Open for an address that hides its host (security review 2026-12-25, seventh round)", async () => {
    await setup([fakeRow("m", { name: "Bank", urls: ["https:///evil.example"] })]);
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    expect(screen.queryByText(/^Opens/)).toBeNull();
  });

  it("offers no Open when no URL is http or https", async () => {
    await setup([fakeRow("m", { name: "Odd", urls: ["javascript:alert(1)", "intent://x#Intent;end", "file:///etc/passwd"] })]);
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it("asks before it deletes, then deletes and goes back", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Delete" }));
    expect(fake.deleteItem).not.toHaveBeenCalled();
    expect(screen.getByText("Move this item to the trash?")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(fake.deleteItem).toHaveBeenCalledWith("personal", "m"));
    await waitFor(() => expect(mockBack).toHaveBeenCalled());
  });

  it("can cancel the delete", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Delete" }));
    await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Move this item to the trash?")).toBeNull();
    expect(fake.deleteItem).not.toHaveBeenCalled();
  });

  it("shows a failed delete and stays", async () => {
    const { fake } = await setup();
    fake.deleteItem.mockRejectedValue(new Error("The vault is locked"));
    await fireEvent.press(screen.getByRole("button", { name: "Delete" }));
    await fireEvent.press(screen.getByRole("button", { name: "Move to trash" }));
    expect(await screen.findByText("The vault is locked")).toBeTruthy();
    expect(mockBack).not.toHaveBeenCalled();
  });

  it("says so when the item is gone (deleted on another device)", async () => {
    const { fake } = await setup();
    fake.rowData = [];
    await act(() => fake.changed());
    expect(screen.getByText("This item no longer exists.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Back" }));
    expect(mockBack).toHaveBeenCalled();
  });
});
