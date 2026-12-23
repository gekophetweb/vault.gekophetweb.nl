import { act, render } from "@testing-library/react-native";
import { AppState, View } from "react-native";

import { FakeSession, fakeGuard } from "../src/test/fake-session";
import { AppShell } from "../src/ui/app-shell";
import { createClipboardGuard } from "../src/platform/expo-clipboard";

let mockUptime = 0;
let mockText = "";
jest.mock("../src/platform/uptime", () => ({ uptime: () => mockUptime }));
jest.mock("expo-clipboard", () => ({
  setStringAsync: async (t: string) => void (mockText = t),
  getStringAsync: async () => mockText,
}));

it("clears a copied password on time when the phone's clock is set back (security review 2026-12-23)", async () => {
  jest.useFakeTimers({ now: 10_000_000_000 });
  try {
    const guard = createClipboardGuard();
    await guard.copy("hunter2", true);
    guard.onBackground();
    mockUptime += 5_000;
    jest.setSystemTime(10_000_000_000 - 3_600_000);
    await guard.onForeground();
    await jest.advanceTimersByTimeAsync(25_000);
    expect(mockText).toBe("");
  } finally {
    jest.useRealTimers();
  }
});

describe("AppShell and the clipboard guard", () => {
  let handler: ((s: string) => void) | undefined;
  beforeEach(() => {
    jest.spyOn(AppState, "addEventListener").mockImplementation(((_t: string, h: (s: string) => void) => {
      handler = h;
      return { remove: jest.fn() };
    }) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  async function setup(patch = {}) {
    const fake = new FakeSession({ phase: "unlocked", ...patch });
    const guard = fakeGuard();
    await render(
      <AppShell session={fake.asSession()} guard={guard as never}>
        <View />
      </AppShell>,
    );
    return { fake, guard };
  }

  it("calls onForeground when the app comes to the front, not when it leaves", async () => {
    const { guard } = await setup();
    await act(() => handler?.("background"));
    expect(guard.onForeground).not.toHaveBeenCalled();
    await act(() => handler?.("active"));
    expect(guard.onForeground).toHaveBeenCalledTimes(1);
  });

  it("tells the guard when the app goes to the background (it stops retrying a clear)", async () => {
    const { guard } = await setup();
    await act(() => handler?.("active"));
    expect(guard.onBackground).not.toHaveBeenCalled();
    await act(() => handler?.("background"));
    expect(guard.onBackground).toHaveBeenCalledTimes(1);
  });

  it("clears the clipboard when the vault locks and when the user signs out", async () => {
    const { fake, guard } = await setup();
    expect(guard.clearNow).not.toHaveBeenCalled();
    await act(() => fake.set({ phase: "locked" }));
    expect(guard.clearNow).toHaveBeenCalledTimes(1);

    const second = await setup();
    await act(() => second.fake.set({ phase: "anon" }));
    expect(second.guard.clearNow).toHaveBeenCalledTimes(1);
  });

  it("does not clear for other state changes", async () => {
    const { fake, guard } = await setup();
    await act(() => fake.set({ vaultChoice: "personal" }));
    await act(() => fake.set({ offerBiometrics: true }));
    expect(guard.clearNow).not.toHaveBeenCalled();
  });
});
