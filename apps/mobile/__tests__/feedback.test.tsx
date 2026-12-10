import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { Linking } from "react-native";

import FeedbackScreen from "../app/feedback";
import { PLAINTEXT_WARNING } from "../src/feedback";
import { FakeSession, coded } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

const mockBack = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ back: mockBack, push: jest.fn() }) }));
jest.mock("expo-constants", () => ({ __esModule: true, default: { expoConfig: { version: "1.2.3" } } }));

async function setup() {
  const fake = new FakeSession({ phase: "unlocked" });
  await render(
    <SessionProvider session={fake.asSession()}>
      <FeedbackScreen />
    </SessionProvider>,
  );
  return fake;
}

const send = () => screen.getByRole("button", { name: "Send feedback" });

beforeEach(() => jest.clearAllMocks());

describe("the feedback form", () => {
  it("shows the plaintext warning and keeps Send off until there is a title and a message", async () => {
    const fake = await setup();
    expect(screen.getByText(PLAINTEXT_WARNING)).toBeTruthy();
    expect(send().props.accessibilityState.disabled).toBe(true);
    await fireEvent.changeText(screen.getByLabelText("Title"), "Crash");
    expect(send().props.accessibilityState.disabled).toBe(true);
    await fireEvent.changeText(screen.getByLabelText("Message"), "   ");
    expect(send().props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(send());
    expect(fake.sendFeedback).not.toHaveBeenCalled();
  });

  it("sends a bug report with the app version and platform, then thanks the user", async () => {
    const fake = await setup();
    expect(screen.getByRole("radio", { name: "Bug" }).props.accessibilityState.checked).toBe(true);
    await fireEvent.changeText(screen.getByLabelText("Title"), " Crash on save ");
    await fireEvent.changeText(screen.getByLabelText("Message"), "It closes.\nEvery time.");
    expect(screen.getByText(/Vault for Android 1\.2\.3/)).toBeTruthy();
    await fireEvent.press(send());
    await waitFor(() => expect(fake.sendFeedback).toHaveBeenCalledTimes(1));
    expect(fake.sendFeedback).toHaveBeenCalledWith({
      type: "bug",
      title: "Crash on save",
      body: "It closes.\nEvery time.",
      context: { client: "mobile", appVersion: "1.2.3", userAgent: expect.stringMatching(/^Android /) },
    });
    expect(await screen.findByText("Thanks, your feedback was sent")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Done" }));
    expect(mockBack).toHaveBeenCalled();
  });

  it("sends a feature request without technical details", async () => {
    const fake = await setup();
    await fireEvent.press(screen.getByRole("radio", { name: "Feature request" }));
    expect(screen.queryByText(/Vault for Android/)).toBeNull();
    await fireEvent.changeText(screen.getByLabelText("Title"), "Dark mode");
    await fireEvent.changeText(screen.getByLabelText("Message"), "Please.");
    await fireEvent.press(send());
    await waitFor(() => expect(fake.sendFeedback).toHaveBeenCalledWith({ type: "feature", title: "Dark mode", body: "Please." }));
  });

  it("limits the title and message to what the server takes, and the message has several lines", async () => {
    await setup();
    expect(screen.getByLabelText("Title").props.maxLength).toBe(200);
    expect(screen.getByLabelText("Message").props.maxLength).toBe(10_000);
    expect(screen.getByLabelText("Message").props.multiline).toBe(true);
  });

  it("keeps the text and says what went wrong when sending fails", async () => {
    const fake = await setup();
    fake.sendFeedback.mockRejectedValueOnce(coded("network", "fetch failed"));
    await fireEvent.changeText(screen.getByLabelText("Title"), "Crash");
    await fireEvent.changeText(screen.getByLabelText("Message"), "Details");
    await fireEvent.press(send());
    expect(await screen.findByText("Can't reach the server")).toBeTruthy();
    expect(screen.getByLabelText("Title").props.value).toBe("Crash");
    expect(screen.queryByText("Thanks, your feedback was sent")).toBeNull();
  });

  it("links to the replies on the web after sending", async () => {
    const open = jest.spyOn(Linking, "openURL").mockResolvedValue();
    await setup();
    await fireEvent.changeText(screen.getByLabelText("Title"), "Crash");
    await fireEvent.changeText(screen.getByLabelText("Message"), "Details");
    await fireEvent.press(send());
    await fireEvent.press(await screen.findByRole("link", { name: "Open feedback on the web" }));
    expect(open).toHaveBeenCalledWith("https://vault.gekophetweb.nl/feedback");
    open.mockRestore();
  });
});
