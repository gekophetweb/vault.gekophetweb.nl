import { act, fireEvent, render, screen } from "@testing-library/react-native";

import VaultScreen from "../app/(vault)/index";
import { FakeSession, fakeGuard } from "../src/test/fake-session";
import { ClipboardProvider } from "../src/ui/clipboard-context";
import { SessionProvider } from "../src/ui/session-context";

jest.mock("expo-router", () => ({ useRouter: () => ({ push: jest.fn(), back: jest.fn() }), useNavigation: () => ({ isFocused: () => true }) }));
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 40, bottom: 24, left: 0, right: 0 }) }));

// Security audit 2026-12-27, twelfth round, finding 8: the app only gave a count of what the server refused.
const change = { id: "a", vault: "t1", vaultName: "Team: Crew", kind: "item" as const, name: "Bank", trashed: true, canSave: true, message: "Storage is full", at: "2026-12-27T10:00:00.000Z" };

async function setup(refused = [change]) {
  const fake = new FakeSession({ phase: "unlocked" });
  fake.status = { ...fake.status, rejected: refused.length };
  fake.refused = refused;
  await render(
    <SessionProvider session={fake.asSession()}>
      <ClipboardProvider guard={fakeGuard() as never}>
        <VaultScreen />
      </ClipboardProvider>
    </SessionProvider>,
  );
  return fake;
}

describe("the changes the server refused", () => {
  it("are listed with their vault, the trash and the reason, and saved again", async () => {
    const fake = await setup();
    expect(screen.getByText("Bank")).toBeTruthy();
    expect(screen.getByText(/Team: Crew\. In the trash\. Storage is full/)).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Save again: Bank" }));
    expect(fake.saveRefused).toHaveBeenCalledWith("t1", "a");
  });

  it("Discard asks first", async () => {
    const fake = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Discard: Bank" }));
    expect(fake.discardRefused).not.toHaveBeenCalled();
    expect(screen.getByText(/only good copy/)).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Keep it" }));
    expect(screen.queryByText(/only good copy/)).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Discard: Bank" }));
    await fireEvent.press(screen.getByRole("button", { name: "Discard for good" }));
    expect(fake.discardRefused).toHaveBeenCalledWith("t1", "a");
  });

  it("lists twenty at most, one that can't be saved without that button, and goes once they are gone", async () => {
    const fake = await setup(Array.from({ length: 23 }, (_, n) => ({ ...change, id: "i" + n, name: "N" + n, canSave: n > 0 })));
    expect(screen.getAllByRole("button", { name: /^Discard: / })).toHaveLength(20);
    expect(screen.getAllByRole("button", { name: /^Save again: / })).toHaveLength(19);
    expect(screen.getByText(/3 more/)).toBeTruthy();
    fake.refused = [];
    await act(() => fake.changed());
    expect(screen.queryByRole("button", { name: /^Discard: / })).toBeNull();
  });
});
