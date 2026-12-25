import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react-native";
import { Linking } from "react-native";

import SettingsScreen from "../app/(vault)/settings";
import type { SessionState } from "../src/session";
import { EU_REGIONS, FakeSession, coded } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

jest.mock("expo-constants", () => ({ __esModule: true, default: { expoConfig: { version: "1.2.3" } } }));
const mockPush = jest.fn();
jest.mock("expo-router", () => ({ Link: ({ children }: { children: unknown }) => children, useRouter: () => ({ push: mockPush }) }));

const UNLOCKED: Partial<SessionState> = { phase: "unlocked", userId: "u1", email: "a@b.nl" };

async function setup(patch: Partial<SessionState> = {}, prepare: (fake: FakeSession) => void = () => {}) {
  const fake = new FakeSession({ ...UNLOCKED, ...patch });
  fake.regionsResult = EU_REGIONS;
  prepare(fake);
  const view = await render(
    <SessionProvider session={fake.asSession()}>
      <SettingsScreen />
    </SessionProvider>,
  );
  await screen.findByText(fake.fingerprint);
  return { fake, ...view };
}

describe("account details", () => {
  it("shows the email, the server with its region, the version and the key fingerprint", async () => {
    await setup();
    expect(screen.getByText("a@b.nl")).toBeTruthy();
    expect(screen.getByText("https://vault.gekophetweb.nl")).toBeTruthy();
    expect(await screen.findByText("Region: Europe")).toBeTruthy();
    expect(screen.getByText("Version 1.2.3")).toBeTruthy();
    expect(screen.getByText("AAAA BBBB CCCC DDDD")).toBeTruthy();
  });

  it("shows no region for a server the list does not hold", async () => {
    const { fake } = await setup({ server: "https://self-hosted.example.nl" });
    await waitFor(() => expect(fake.regions).toHaveBeenCalled());
    expect(screen.getByText("https://self-hosted.example.nl")).toBeTruthy();
    expect(screen.queryByText(/Region:/)).toBeNull();
  });

  it("says when the fingerprint cannot be shown", async () => {
    const fake = new FakeSession({ ...UNLOCKED });
    fake.account.mockReturnValue({ myFingerprint: async () => Promise.reject(new Error("broken key")) });
    await render(
      <SessionProvider session={fake.asSession()}>
        <SettingsScreen />
      </SessionProvider>,
    );
    expect(await screen.findByText("Couldn't show your key fingerprint.")).toBeTruthy();
  });
});

describe("appearance", () => {
  it("offers the phone's setting (the default), light and dark, and sets the choice", async () => {
    const { fake } = await setup();
    const options = within(screen.getByLabelText("Appearance")).getAllByRole("radio");
    expect(options.map((o) => o.props.accessibilityLabel)).toEqual(["Same as phone", "Light", "Dark"]);
    expect(options.map((o) => o.props.accessibilityState.checked)).toEqual([true, false, false]);
    await fireEvent.press(screen.getByRole("radio", { name: "Dark" }));
    expect(fake.setAppearance).toHaveBeenCalledWith("dark");
    expect(screen.getByRole("radio", { name: "Dark" }).props.accessibilityState.checked).toBe(true);
  });

  it("keeps the old choice and says so when it cannot be saved", async () => {
    const { fake } = await setup();
    fake.setAppearance.mockRejectedValue(coded("storage", "The disk is full"));
    await fireEvent.press(screen.getByRole("radio", { name: "Dark" }));
    expect(await screen.findByText("The disk is full")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Same as phone" }).props.accessibilityState.checked).toBe(true);
  });
});

describe("auto-lock", () => {
  it("lists exactly the six choices with 5 minutes selected by default", async () => {
    await setup();
    await waitFor(() => expect(screen.getByRole("radio", { name: "5 minutes" }).props.accessibilityState.checked).toBe(true));
    const options = within(screen.getByLabelText("Auto-lock")).getAllByRole("radio");
    expect(options.map((o) => o.props.accessibilityLabel)).toEqual(["Immediately", "1 minute", "5 minutes", "15 minutes", "1 hour", "Never"]);
    expect(options.map((o) => o.props.accessibilityState.checked)).toEqual([false, false, true, false, false, false]);
  });

  it("selects the stored choice", async () => {
    await setup({}, (f) => (f.autoLock = "never"));
    await waitFor(() => expect(screen.getByRole("radio", { name: "Never" }).props.accessibilityState.checked).toBe(true));
    expect(screen.getByRole("radio", { name: "5 minutes" }).props.accessibilityState.checked).toBe(false);
  });

  it("sets the choice on the session", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("radio", { name: "1 hour" }));
    expect(fake.setAutoLock).toHaveBeenCalledWith(60);
    await waitFor(() => expect(screen.getByRole("radio", { name: "1 hour" }).props.accessibilityState.checked).toBe(true));
    await fireEvent.press(screen.getByRole("radio", { name: "Immediately" }));
    expect(fake.setAutoLock).toHaveBeenLastCalledWith("immediately");
    await fireEvent.press(screen.getByRole("radio", { name: "1 minute" }));
    expect(fake.setAutoLock).toHaveBeenLastCalledWith(1);
  });

  it("keeps the old choice and says so when it cannot be saved", async () => {
    const { fake } = await setup();
    fake.setAutoLock.mockRejectedValue(coded("storage", "The disk is full"));
    await fireEvent.press(screen.getByRole("radio", { name: "15 minutes" }));
    expect(await screen.findByText("The disk is full")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "5 minutes" }).props.accessibilityState.checked).toBe(true);
  });
});

describe("biometric unlock", () => {
  it("is hidden when the phone has no strong biometric", async () => {
    const { fake } = await setup({}, (f) => (f.bioAvailable = false));
    await waitFor(() => expect(fake.biometricsAvailable).toHaveBeenCalled());
    expect(screen.queryByRole("switch", { name: "Unlock with biometrics" })).toBeNull();
  });

  it("is off to begin with and turns on with the switch", async () => {
    const { fake } = await setup();
    const sw = await screen.findByRole("switch", { name: "Unlock with biometrics" });
    expect(sw.props.value).toBe(false);
    expect(fake.enableBiometrics).not.toHaveBeenCalled();
    fake.enableBiometrics.mockImplementation(async () => fake.set({ biometric: "on" }));
    await fireEvent(sw, "valueChange", true);
    await waitFor(() => expect(fake.enableBiometrics).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Unlock with biometrics" }).props.value).toBe(true));
  });

  it("turns off with the switch", async () => {
    const { fake } = await setup({ biometric: "on" });
    const sw = await screen.findByRole("switch", { name: "Unlock with biometrics" });
    expect(sw.props.value).toBe(true);
    fake.disableBiometrics.mockImplementation(async () => fake.set({ biometric: "off" }));
    await fireEvent(sw, "valueChange", false);
    await waitFor(() => expect(fake.disableBiometrics).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Unlock with biometrics" }).props.value).toBe(false));
  });

  it("says why it could not be turned on, and stays off", async () => {
    const { fake } = await setup();
    fake.enableBiometrics.mockRejectedValue(coded("biometrics_unavailable", "No strong biometric is set up on this phone"));
    await fireEvent(await screen.findByRole("switch", { name: "Unlock with biometrics" }), "valueChange", true);
    expect(await screen.findByText("No strong biometric is set up on this phone")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Unlock with biometrics" }).props.value).toBe(false);
  });

  it("stays reachable to turn off when it is on but the phone no longer reports one", async () => {
    await setup({ biometric: "password_required" }, (f) => (f.bioAvailable = false));
    expect(await screen.findByRole("switch", { name: "Unlock with biometrics" })).toBeTruthy();
    expect(screen.getByText("Enter your master password to use it again (required every 14 days).")).toBeTruthy();
  });
});

describe("lock and sign out", () => {
  it("locks", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Lock" }));
    expect(fake.lock).toHaveBeenCalledTimes(1);
  });

  it("signs out at once when nothing is waiting to sync", async () => {
    const { fake } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(fake.signOut).toHaveBeenCalledTimes(1));
  });

  it("asks first when changes are waiting", async () => {
    const { fake } = await setup();
    fake.pendingCount.mockResolvedValue(2);
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("2 changes have not synced yet and will be lost if you sign out. Sign out anyway?")).toBeTruthy();
    expect(fake.signOut).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
    expect(fake.signOut).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    await fireEvent.press(await screen.findByRole("button", { name: "Sign out anyway" }));
    await waitFor(() => expect(fake.signOut).toHaveBeenCalledTimes(1));
  });
});

describe("web app links", () => {
  let open: jest.SpyInstance;
  beforeEach(() => {
    open = jest.spyOn(Linking, "openURL").mockResolvedValue();
  });
  afterEach(() => open.mockRestore());

  it("opens change password, import, export, manage teams and feedback on the server", async () => {
    await setup();
    const cases: [string, string][] = [
      ["Change password", "https://vault.gekophetweb.nl/vault/settings"],
      ["Import items", "https://vault.gekophetweb.nl/vault/import"],
      ["Export items", "https://vault.gekophetweb.nl/vault/export"],
      ["Manage teams", "https://vault.gekophetweb.nl/teams"],
      ["Feedback and replies", "https://vault.gekophetweb.nl/feedback"],
    ];
    for (const [name, url] of cases) {
      await fireEvent.press(screen.getByRole("link", { name }));
      expect(open).toHaveBeenLastCalledWith(url);
    }
    expect(open).toHaveBeenCalledTimes(5);
  });

  it("follows the configured server", async () => {
    await setup({ server: "https://self-hosted.example.nl/" });
    await fireEvent.press(screen.getByRole("link", { name: "Import items" }));
    expect(open).toHaveBeenCalledWith("https://self-hosted.example.nl/vault/import");
  });

  it("says when a page cannot be opened", async () => {
    await setup();
    open.mockRejectedValue(new Error("no browser"));
    await fireEvent.press(screen.getByRole("link", { name: "Export items" }));
    expect(await screen.findByText("Could not open this page.")).toBeTruthy();
  });
});

describe("feedback", () => {
  it("opens the feedback form in the app", async () => {
    mockPush.mockClear();
    await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Send feedback" }));
    expect(mockPush).toHaveBeenCalledWith("/feedback");
  });
});

describe("the developer link", () => {
  it("is there in a debug build", async () => {
    await setup();
    expect(screen.getByText("Crypto self-test")).toBeTruthy();
  });
});

// A tick for effects that resolve after the first render.
afterEach(() => act(async () => {}));
