import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import VaultScreen from "../app/(vault)/index";
import { FakeSession, fakeGuard } from "../src/test/fake-session";
import { ClipboardProvider } from "../src/ui/clipboard-context";
import { DEVICE_VOUCH_COPY, DEVICE_VOUCH_WARNING } from "../src/ui/DeviceVouchBanner";
import { SessionProvider } from "../src/ui/session-context";

jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock("expo-router", () => ({
  useNavigation: () => ({ isFocused: () => true }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useLocalSearchParams: () => ({}),
}));

async function vaultList(unvouched: boolean) {
  const fake = new FakeSession({ phase: "unlocked" });
  fake.unvouched = unvouched;
  await render(
    <SessionProvider session={fake.asSession()}>
      <ClipboardProvider guard={fakeGuard() as never}>
        <VaultScreen />
      </ClipboardProvider>
    </SessionProvider>,
  );
  return fake;
}

describe("vault list: a phone waiting to be confirmed", () => {
  it("shows nothing on a confirmed phone", async () => {
    await vaultList(false);
    expect(screen.queryByText("Confirm this phone")).toBeNull();
  });

  it("asks for another device; 'I have no other device' warns first, and only then vouches", async () => {
    const fake = await vaultList(true);
    expect(screen.getByText("Confirm this phone")).toBeTruthy();
    expect(screen.getByText(DEVICE_VOUCH_COPY)).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "I have no other device" }));
    expect(screen.getByText(DEVICE_VOUCH_WARNING)).toBeTruthy();
    expect(fake.vouchDevice).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(DEVICE_VOUCH_WARNING)).toBeNull();
    expect(fake.vouchDevice).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByRole("button", { name: "I have no other device" }));
    await fireEvent.press(screen.getByRole("button", { name: "I have no other device, open my teams" }));
    expect(fake.vouchDevice).toHaveBeenCalledTimes(1);
    fake.changed();
    await waitFor(() => expect(screen.queryByText("Confirm this phone")).toBeNull());
  });
});
