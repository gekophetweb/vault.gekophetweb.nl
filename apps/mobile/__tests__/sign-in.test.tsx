import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { Linking } from "react-native";

import SignInScreen from "../app/sign-in";
import type { SessionState } from "../src/session";
import { EU_REGIONS, FakeSession, coded } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

jest.mock("expo-constants", () => ({ __esModule: true, default: { expoConfig: { version: "1.2.3" } } }));

async function setup(patch: Partial<SessionState> = {}, regions = EU_REGIONS as typeof EU_REGIONS | null) {
  const fake = new FakeSession(patch);
  fake.regionsResult = regions;
  const view = await render(
    <SessionProvider session={fake.asSession()}>
      <SignInScreen />
    </SessionProvider>,
  );
  return { fake, ...view };
}

async function fillAndSubmit(email = "a@b.nl", password = "pw") {
  await fireEvent.changeText(screen.getByLabelText("Email"), email);
  await fireEvent.changeText(screen.getByLabelText("Master password"), password);
  await fireEvent.press(screen.getByRole("button", { name: "Sign in" }));
}

describe("sign-in", () => {
  it("shows the app version", async () => {
    await setup();
    expect(screen.getByText("Version 1.2.3")).toBeTruthy();
  });

  it("says that each server needs a master password of its own", async () => {
    await setup();
    expect(screen.getByText(/don't use for another Vault server or region/)).toBeTruthy();
  });

  it("signs in with the trimmed email and the password", async () => {
    const { fake } = await setup();
    await fillAndSubmit("  a@b.nl ", "pw");
    await waitFor(() => expect(fake.signIn).toHaveBeenCalledWith("a@b.nl", "pw"));
  });

  it("asks for the 2FA code and submits it", async () => {
    const { fake } = await setup({ totpRequired: true });
    expect(screen.queryByLabelText("Master password")).toBeNull();
    await fireEvent.changeText(screen.getByLabelText("2FA code"), " 123456 ");
    await fireEvent.press(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(fake.submitTotp).toHaveBeenCalledWith("123456"));
    await fireEvent.press(screen.getByRole("button", { name: "Start over" }));
    expect(fake.cancelSignIn).toHaveBeenCalled();
  });

  it("shows a wrong password", async () => {
    const { fake } = await setup();
    fake.signIn.mockRejectedValue(coded("wrong_password", "Wrong master password"));
    await fillAndSubmit();
    expect(await screen.findByText("Wrong master password")).toBeTruthy();
  });

  it("shows the server's refusal of the credentials as a wrong password", async () => {
    const { fake } = await setup();
    fake.signIn.mockRejectedValue(coded("invalid_credentials", "bad"));
    await fillAndSubmit();
    expect(await screen.findByText(/^Wrong email or master password/)).toBeTruthy();
  });

  it("shows an unreachable server", async () => {
    const { fake } = await setup();
    fake.signIn.mockRejectedValue(coded("network", "Can't reach the server"));
    await fillAndSubmit();
    expect(await screen.findByText("Can't reach the server")).toBeTruthy();
  });

  it("shows the notice from the session", async () => {
    await setup({ notice: "Your session ended. Sign in again." });
    expect(screen.getByText("Your session ended. Sign in again.")).toBeTruthy();
  });

  it("sets the server from Advanced and shows its error", async () => {
    const { fake } = await setup();
    expect(screen.queryByLabelText("Server address")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Advanced" }));
    fake.setServer.mockRejectedValueOnce(coded("bad_server", "That is not a server address"));
    await fireEvent.changeText(screen.getByLabelText("Server address"), "nonsense");
    await fireEvent.press(screen.getByRole("button", { name: "Save server" }));
    expect(await screen.findByText("That is not a server address")).toBeTruthy();
    expect(fake.setServer).toHaveBeenCalledWith("nonsense");

    await fireEvent.changeText(screen.getByLabelText("Server address"), "https://vault.example.nl");
    await fireEvent.press(screen.getByRole("button", { name: "Save server" }));
    await waitFor(() => expect(fake.setServer).toHaveBeenLastCalledWith("https://vault.example.nl"));
    await waitFor(() => expect(screen.queryByText("That is not a server address")).toBeNull());
  });

  it("opens the web app's register and recover pages on the configured server", async () => {
    const open = jest.spyOn(Linking, "openURL").mockImplementation(async () => {});
    await setup({ server: "https://vault.example.nl" });
    await fireEvent.press(screen.getByRole("link", { name: "Create an account" }));
    expect(open).toHaveBeenCalledWith("https://vault.example.nl/register");
    await fireEvent.press(screen.getByRole("link", { name: "Forgot password" }));
    expect(open).toHaveBeenCalledWith("https://vault.example.nl/recover");
    open.mockRestore();
  });
});

describe("sign-in guards", () => {
  it("submits once when the button and the keyboard's submit fire together", async () => {
    const { fake } = await setup();
    let release: () => void = () => undefined;
    fake.signIn.mockImplementation(() => new Promise<void>((r) => (release = r)));
    await fireEvent.changeText(screen.getByLabelText("Email"), "a@b.nl");
    await fireEvent.changeText(screen.getByLabelText("Master password"), "pw");
    await fireEvent.press(screen.getByRole("button", { name: "Sign in" }));
    await fireEvent(screen.getByLabelText("Master password"), "submitEditing");
    expect(fake.signIn).toHaveBeenCalledTimes(1);
    await act(async () => release());
  });

  it("asks for the password used here before when changes wait under an old key", async () => {
    const { fake } = await setup();
    fake.signIn.mockRejectedValueOnce(coded("old_password_needed", "1 change made on this device hasn't been synced yet"));
    await fillAndSubmit();
    await fireEvent.changeText(await screen.findByLabelText("Master password you used here before"), "old pw");
    await fireEvent.press(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(fake.signIn).toHaveBeenLastCalledWith("a@b.nl", "pw", { previousPassword: "old pw" }));
  });

  it("starts over once", async () => {
    const { fake } = await setup({ totpRequired: true });
    let release: () => void = () => undefined;
    fake.cancelSignIn.mockImplementation(() => new Promise<void>((r) => (release = r)));
    const start = screen.getByRole("button", { name: "Start over" });
    await fireEvent.press(start);
    await fireEvent.press(start);
    expect(fake.cancelSignIn).toHaveBeenCalledTimes(1);
    await act(async () => release());
  });
});

describe("sign-in regions", () => {
  it("shows the list with the current region selected and switches with setServer(origin)", async () => {
    const { fake } = await setup();
    const eu = await screen.findByRole("radio", { name: "Europe" });
    expect(eu).toBeChecked();
    expect(screen.getByRole("radio", { name: "United States" })).not.toBeChecked();
    await fireEvent.press(screen.getByRole("radio", { name: "United States" }));
    await waitFor(() => expect(fake.setServer).toHaveBeenCalledWith("https://us.vault.gekophetweb.nl"));
  });

  it("shows the picked region's address in Advanced, and Save server keeps it", async () => {
    const { fake } = await setup();
    await fireEvent.press(await screen.findByRole("radio", { name: "United States" }));
    await act(() => fake.set({ server: "https://us.vault.gekophetweb.nl" }));
    await fireEvent.press(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Server address").props.value).toBe("https://us.vault.gekophetweb.nl");
    await fireEvent.press(screen.getByRole("button", { name: "Save server" }));
    await waitFor(() => expect(fake.setServer).toHaveBeenLastCalledWith("https://us.vault.gekophetweb.nl"));
  });

  it("does not switch when the current region is picked again", async () => {
    const { fake } = await setup();
    await fireEvent.press(await screen.findByRole("radio", { name: "Europe" }));
    expect(fake.setServer).not.toHaveBeenCalled();
  });

  it("shows why a switch failed", async () => {
    const { fake } = await setup();
    fake.setServer.mockRejectedValue(coded("bad_server", "Nope"));
    await fireEvent.press(await screen.findByRole("radio", { name: "United States" }));
    expect(await screen.findByText("Nope")).toBeTruthy();
  });

  it("is hidden without a list", async () => {
    const { fake } = await setup({}, null);
    await waitFor(() => expect(fake.regions).toHaveBeenCalled());
    expect(screen.queryByText("Region")).toBeNull();
  });

  it("is hidden when the server is not in its own list", async () => {
    const { fake } = await setup({ server: "https://self-hosted.example.nl" });
    await waitFor(() => expect(fake.regions).toHaveBeenCalled());
    expect(screen.queryByText("Region")).toBeNull();
  });

  it("is hidden for a single region", async () => {
    const { fake } = await setup({}, { current: "eu", regions: [EU_REGIONS.regions[0]!] });
    await waitFor(() => expect(fake.regions).toHaveBeenCalled());
    expect(screen.queryByText("Region")).toBeNull();
  });
});
