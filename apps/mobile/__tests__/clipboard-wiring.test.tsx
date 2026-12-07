import { act, render } from "@testing-library/react-native";
import { AppState, View } from "react-native";

import { FakeSession, fakeGuard } from "../src/test/fake-session";
import { AppShell } from "../src/ui/app-shell";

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
