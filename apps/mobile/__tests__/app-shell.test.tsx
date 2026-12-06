import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { preventScreenCaptureAsync } from "expo-screen-capture";
import { AppState, Text, View } from "react-native";

import { FakeSession, fakeGuard } from "../src/test/fake-session";
import { AppShell } from "../src/ui/app-shell";

jest.mock("expo-screen-capture", () => ({ preventScreenCaptureAsync: jest.fn(async () => {}) }));

describe("AppShell", () => {
  let handler: ((s: string) => void) | undefined;
  const remove = jest.fn();

  beforeEach(() => {
    handler = undefined;
    jest.mocked(preventScreenCaptureAsync).mockClear();
    jest.spyOn(AppState, "addEventListener").mockImplementation(((_t: string, h: (s: string) => void) => {
      handler = h;
      return { remove };
    }) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  async function setup(patch = {}) {
    const fake = new FakeSession(patch);
    await render(
      <AppShell session={fake.asSession()} guard={fakeGuard() as never}>
        <View testID="child">
          <Text>content</Text>
        </View>
      </AppShell>,
    );
    return fake;
  }

  it("blocks screenshots and recents previews once", async () => {
    await setup();
    expect(preventScreenCaptureAsync).toHaveBeenCalledTimes(1);
  });

  it("forwards active and background, and ignores inactive", async () => {
    const fake = await setup();
    await act(() => handler?.("background"));
    await act(() => handler?.("inactive"));
    await act(() => handler?.("active"));
    expect(fake.onAppState.mock.calls).toEqual([["background"], ["active"]]);
  });

  it("forwards touches", async () => {
    const fake = await setup();
    fireEvent(screen.getByTestId("child"), "touchStart", { nativeEvent: {} });
    expect(fake.touch).toHaveBeenCalled();
  });

  it("shows no biometric offer unless the session wants one while unlocked", async () => {
    await setup({ phase: "locked", offerBiometrics: true });
    expect(screen.queryByText("Unlock with your fingerprint?")).toBeNull();
  });

  it("offers biometrics once unlocked: Turn on", async () => {
    const fake = await setup({ phase: "unlocked", offerBiometrics: true });
    expect(screen.getByText("Unlock with your fingerprint?")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Turn on" }));
    expect(fake.enableBiometrics).toHaveBeenCalled();
    expect(fake.declineBiometricOffer).not.toHaveBeenCalled();
  });

  it("offers biometrics once unlocked: Not now", async () => {
    const fake = await setup({ phase: "unlocked", offerBiometrics: true });
    await fireEvent.press(screen.getByRole("button", { name: "Not now" }));
    expect(fake.declineBiometricOffer).toHaveBeenCalled();
    expect(fake.enableBiometrics).not.toHaveBeenCalled();
  });

  it("shows why turning it on failed, and the offer can be answered again", async () => {
    const fake = new FakeSession({ phase: "unlocked", offerBiometrics: true });
    fake.enableBiometrics.mockRejectedValueOnce(new Error("No fingerprint is enrolled"));
    await render(
      <AppShell session={fake.asSession()} guard={fakeGuard() as never}>
        <View />
      </AppShell>,
    );
    await fireEvent.press(screen.getByRole("button", { name: "Turn on" }));
    expect(await screen.findByText("No fingerprint is enrolled")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(fake.enableBiometrics).toHaveBeenCalledTimes(2));
  });

  it("answers the offer once when it is pressed again while still busy", async () => {
    const fake = await setup({ phase: "unlocked", offerBiometrics: true });
    let release: () => void = () => undefined;
    fake.enableBiometrics.mockImplementation(() => new Promise<void>((r) => (release = r)));
    await fireEvent.press(screen.getByRole("button", { name: "Turn on" }));
    await fireEvent.press(screen.getByRole("button", { name: "Not now" }));
    expect(fake.enableBiometrics).toHaveBeenCalledTimes(1);
    expect(fake.declineBiometricOffer).not.toHaveBeenCalled();
    await act(async () => release());
  });

  it("starts a reopened offer without the old error", async () => {
    const fake = new FakeSession({ phase: "unlocked", offerBiometrics: true });
    fake.enableBiometrics.mockRejectedValueOnce(new Error("No fingerprint is enrolled"));
    await render(
      <AppShell session={fake.asSession()} guard={fakeGuard() as never}>
        <View />
      </AppShell>,
    );
    await fireEvent.press(screen.getByRole("button", { name: "Turn on" }));
    await screen.findByText("No fingerprint is enrolled");
    await act(() => fake.set({ offerBiometrics: false }));
    await act(() => fake.set({ offerBiometrics: true }));
    expect(screen.queryByText("No fingerprint is enrolled")).toBeNull();
  });

  it("warns in development when the runtime screen-capture block fails", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.mocked(preventScreenCaptureAsync).mockRejectedValueOnce(new Error("native module missing"));
    await setup();
    await waitFor(() => expect(warn).toHaveBeenCalledWith("preventScreenCaptureAsync failed:", "native module missing"));
  });

  it("closes the offer when the session no longer wants it", async () => {
    const fake = await setup({ phase: "unlocked", offerBiometrics: true });
    await act(() => fake.set({ offerBiometrics: false }));
    expect(screen.queryByText("Unlock with your fingerprint?")).toBeNull();
  });

  it("stops listening when it goes away", async () => {
    await setup();
    await screen.unmount();
    expect(remove).toHaveBeenCalled();
  });
});
