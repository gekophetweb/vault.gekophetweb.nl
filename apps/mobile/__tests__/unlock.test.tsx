import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import UnlockScreen from "../app/unlock";
import type { SessionState } from "../src/session";
import { EU_REGIONS, FakeSession, coded } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

jest.mock("expo-constants", () => ({ __esModule: true, default: { expoConfig: { version: "1.2.3" } } }));

const LOCKED: Partial<SessionState> = { phase: "locked", userId: "u1", email: "a@b.nl" };

async function setup(patch: Partial<SessionState> = {}) {
  const fake = new FakeSession({ ...LOCKED, ...patch });
  fake.regionsResult = EU_REGIONS;
  const view = await render(
    <SessionProvider session={fake.asSession()}>
      <UnlockScreen />
    </SessionProvider>,
  );
  return { fake, ...view };
}

describe("unlock with the master password", () => {
  it("shows the app version", async () => {
    await setup();
    expect(screen.getByText("Version 1.2.3")).toBeTruthy();
  });

  it("shows the account and the region name when known", async () => {
    await setup();
    expect(screen.getByText("a@b.nl")).toBeTruthy();
    expect(await screen.findByText("Region: Europe")).toBeTruthy();
  });

  it("shows no region for an unknown server", async () => {
    const { fake } = await setup({ server: "https://self-hosted.example.nl" });
    await waitFor(() => expect(fake.regions).toHaveBeenCalled());
    expect(screen.queryByText(/Region:/)).toBeNull();
  });

  it("unlocks with the password", async () => {
    const { fake } = await setup();
    await fireEvent.changeText(screen.getByLabelText("Master password"), "pw");
    await fireEvent.press(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(fake.unlock).toHaveBeenCalledWith("pw"));
    expect(fake.unlockWithBiometrics).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /fingerprint/i })).toBeNull();
  });

  it("shows a wrong password and a missing password", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Unlock" }));
    expect(fake.unlock).not.toHaveBeenCalled();
    fake.unlock.mockRejectedValue(coded("wrong_password", "Wrong master password"));
    await fireEvent.changeText(screen.getByLabelText("Master password"), "x");
    await fireEvent.press(screen.getByRole("button", { name: "Unlock" }));
    expect(await screen.findByText("Wrong master password")).toBeTruthy();
  });

  it("shows other failures with their message", async () => {
    const { fake } = await setup();
    fake.unlock.mockRejectedValue(coded("decrypt", "The vault cache is damaged"));
    await fireEvent.changeText(screen.getByLabelText("Master password"), "x");
    await fireEvent.press(screen.getByRole("button", { name: "Unlock" }));
    expect(await screen.findByText("The vault cache is damaged")).toBeTruthy();
  });

  it("shows the notice", async () => {
    await setup({ notice: "Biometrics changed. Use your master password." });
    expect(screen.getByText("Biometrics changed. Use your master password.")).toBeTruthy();
  });
});

describe("unlock guards", () => {
  it("unlocks once when the button and the keyboard's submit fire together", async () => {
    const { fake } = await setup();
    let release: () => void = () => undefined;
    fake.unlock.mockImplementation(() => new Promise<void>((r) => (release = r)));
    await fireEvent.changeText(screen.getByLabelText("Master password"), "pw");
    await fireEvent.press(screen.getByRole("button", { name: "Unlock" }));
    await fireEvent(screen.getByLabelText("Master password"), "submitEditing");
    expect(fake.unlock).toHaveBeenCalledTimes(1);
    await act(async () => release());
  });
});

describe("sign out from the lock screen", () => {
  it("signs out at once when nothing is waiting to sync", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(fake.signOut).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/not synced yet/)).toBeNull();
  });

  it("asks first when changes are waiting, and signs out only on 'Sign out anyway'", async () => {
    const { fake } = await setup();
    fake.pendingCount.mockResolvedValue(3);
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("3 changes have not synced yet and will be lost if you sign out. Sign out anyway?")).toBeTruthy();
    expect(fake.signOut).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/not synced yet/)).toBeNull();
    expect(fake.signOut).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    await fireEvent.press(await screen.findByRole("button", { name: "Sign out anyway" }));
    await waitFor(() => expect(fake.signOut).toHaveBeenCalledTimes(1));
  });

  it("says '1 change' for one", async () => {
    const { fake } = await setup();
    fake.pendingCount.mockResolvedValue(1);
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("1 change has not synced yet and will be lost if you sign out. Sign out anyway?")).toBeTruthy();
  });

  it("shows why signing out failed", async () => {
    const { fake } = await setup();
    fake.signOut.mockRejectedValue(coded("network", "Can't reach the server"));
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Could not sign out: Can't reach the server")).toBeTruthy();
  });
});

describe("unlock with biometrics", () => {
  it("opens the prompt once on mount and shows the master password only on request", async () => {
    const { fake } = await setup({ biometric: "on" });
    await waitFor(() => expect(fake.unlockWithBiometrics).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText("Master password")).toBeNull();

    // A cancelled prompt resolves still locked; re-rendering must not open it again.
    await act(() => fake.set({ notice: "Fingerprint cancelled" }));
    await act(() => fake.set({ email: "a@b.nl" }));
    await Promise.resolve();
    expect(fake.unlockWithBiometrics).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByRole("button", { name: "Use master password" }));
    expect(screen.getByLabelText("Master password")).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText("Master password"), "pw");
    await fireEvent.press(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(fake.unlock).toHaveBeenCalledWith("pw"));
  });

  it("opens the prompt again on the button", async () => {
    const { fake } = await setup({ biometric: "on" });
    await waitFor(() => expect(fake.unlockWithBiometrics).toHaveBeenCalledTimes(1));
    await fireEvent.press(screen.getByRole("button", { name: "Unlock with fingerprint" }));
    await waitFor(() => expect(fake.unlockWithBiometrics).toHaveBeenCalledTimes(2));
  });

  it("shows a failed prompt", async () => {
    const fake = new FakeSession({ ...LOCKED, biometric: "on" });
    fake.unlockWithBiometrics.mockRejectedValue(new Error("Fingerprint hardware is busy"));
    await render(
      <SessionProvider session={fake.asSession()}>
        <UnlockScreen />
      </SessionProvider>,
    );
    expect(await screen.findByText("Fingerprint hardware is busy")).toBeTruthy();
  });

  it("asks for the master password when it is due: no biometric button, no prompt", async () => {
    const { fake } = await setup({ biometric: "password_required" });
    expect(screen.getByText("Enter your master password (required every 14 days)")).toBeTruthy();
    expect(screen.getByLabelText("Master password")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /fingerprint/i })).toBeNull();
    await Promise.resolve();
    expect(fake.unlockWithBiometrics).not.toHaveBeenCalled();
  });
});
