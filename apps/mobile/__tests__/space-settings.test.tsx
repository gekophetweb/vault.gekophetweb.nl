import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import SpaceSettingsScreen from "../app/space-settings";
import { FakeSession, coded } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

const mockBack = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ back: mockBack, push: jest.fn() }), useLocalSearchParams: () => ({ id: "v1" }) }));

async function setup(kind: "vault" | "team" = "vault", named: { name: string; ownName?: string } = { name: "Hobby" }) {
  const fake = new FakeSession({ phase: "unlocked" });
  fake.options = [
    { id: "personal", name: "My vault", kind: "mine" },
    { id: "v1", ...named, kind },
  ];
  await render(
    <SessionProvider session={fake.asSession()}>
      <SpaceSettingsScreen />
    </SessionProvider>,
  );
  return fake;
}

beforeEach(() => jest.clearAllMocks());

describe("space settings", () => {
  // Security audit 2026-12-28, thirteenth round: "(since …)" tells two of the same name apart, and isn't part of the name.
  it("the name to change is the vault's own, not the one that tells it apart", async () => {
    await setup("vault", { name: "Hobby (since 2026-12-12)", ownName: "Hobby" });
    expect(screen.getByLabelText("Name").props.value).toBe("Hobby");
    expect(screen.getByRole("button", { name: "Save name" }).props.accessibilityState.disabled).toBe(true);
  });

  it("renames", async () => {
    const fake = await setup();
    expect(screen.getByLabelText("Name").props.value).toBe("Hobby");
    await fireEvent.changeText(screen.getByLabelText("Name"), " Garden ");
    await fireEvent.press(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(fake.renameSpace).toHaveBeenCalledWith("v1", "Garden"));
  });

  it("deletes after the master password, then goes back", async () => {
    const fake = await setup();
    expect(screen.getByRole("button", { name: "Delete vault" }).props.accessibilityState.disabled).toBe(true);
    await fireEvent.changeText(screen.getByLabelText("Master password"), "hunter2");
    await fireEvent.press(screen.getByRole("button", { name: "Delete vault" }));
    await waitFor(() => expect(fake.deleteSpace).toHaveBeenCalledWith("v1", "hunter2", undefined));
    expect(mockBack).toHaveBeenCalled();
  });

  it("asks for the authenticator code when the server wants one, and sends it", async () => {
    const fake = await setup();
    fake.deleteSpace.mockRejectedValueOnce(coded("totp_required", "code needed"));
    await fireEvent.changeText(screen.getByLabelText("Master password"), "hunter2");
    await fireEvent.press(screen.getByRole("button", { name: "Delete vault" }));
    await fireEvent.changeText(await screen.findByLabelText("Code from your authenticator app"), " 123456 ");
    await fireEvent.press(screen.getByRole("button", { name: "Delete vault" }));
    await waitFor(() => expect(fake.deleteSpace).toHaveBeenLastCalledWith("v1", "hunter2", "123456"));
    expect(mockBack).toHaveBeenCalled();
  });

  it("wrong password shows the error, nothing is deleted, the screen stays", async () => {
    const fake = await setup();
    fake.deleteSpace.mockRejectedValue(coded("wrong_password", "Wrong master password"));
    await fireEvent.changeText(screen.getByLabelText("Master password"), "nope");
    await fireEvent.press(screen.getByRole("button", { name: "Delete vault" }));
    expect(await screen.findByText("Wrong master password")).toBeTruthy();
    expect(mockBack).not.toHaveBeenCalled();
  });

  it("offers no rename or delete for a team: it is managed on the web", async () => {
    await setup("team");
    expect(screen.queryByRole("button", { name: "Delete vault" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save name" })).toBeNull();
    expect(screen.getByRole("link", { name: "Manage teams" })).toBeTruthy();
  });
});
