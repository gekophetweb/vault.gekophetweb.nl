import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import ItemEditScreen from "../app/item/edit";
import { FakeSession, fakeGuard } from "../src/test/fake-session";
import { ClipboardProvider } from "../src/ui/clipboard-context";
import { SessionProvider } from "../src/ui/session-context";

let mockCounter = 0;
jest.mock("@vault/core", () => ({
  generatePassword: (o: { length: number }) => `gen${++mockCounter}-${o.length}`,
  generatePassphrase: () => "word-word",
  passwordEntropy: () => 100,
  passphraseEntropy: () => 60,
  parseTotpInput: () => ({}),
  toOtpauthUri: () => "",
  newItemPayload: (x: unknown) => x,
}));
jest.mock("expo-router", () => ({ useRouter: () => ({ back: jest.fn(), push: jest.fn() }), useLocalSearchParams: () => ({}) }));
jest.mock("expo-image-picker", () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock("expo-camera", () => ({ scanFromURLAsync: jest.fn(), CameraView: () => null, useCameraPermissions: jest.fn() }));
jest.mock("expo-clipboard", () => ({ getStringAsync: jest.fn() }));
jest.mock("../src/platform/expo-fs", () => ({ ExpoFs: jest.fn(() => ({ remove: jest.fn(async () => {}), documentRoot: "file:///docs" })) }));

async function setup() {
  const fake = new FakeSession({ phase: "unlocked" });
  const view = await render(
    <SessionProvider session={fake.asSession()}>
      <ClipboardProvider guard={fakeGuard() as never}>
        <ItemEditScreen />
      </ClipboardProvider>
    </SessionProvider>,
  );
  return { fake, ...view };
}

beforeEach(() => {
  mockCounter = 0;
});

describe("the generator sheet of the item form", () => {
  it("is closed to begin with and opens from the password field", async () => {
    await setup();
    expect(screen.queryByRole("button", { name: "Use this password" })).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Generate a password" }));
    expect(await screen.findByRole("button", { name: "Use this password" })).toBeTruthy();
  });

  it("puts the shown value in the password field and closes", async () => {
    const { fake } = await setup();
    await fireEvent.changeText(screen.getByLabelText("Name"), "Mail");
    await fireEvent.changeText(screen.getByLabelText("Password"), "old");
    await fireEvent.press(screen.getByRole("button", { name: "Generate a password" }));
    await screen.findByTestId("generated");
    await fireEvent.press(screen.getByRole("button", { name: "Regenerate" }));
    const shown = screen.getByTestId("generated").props.children as string;
    await fireEvent.press(screen.getByRole("button", { name: "Use this password" }));

    expect(screen.queryByTestId("generated")).toBeNull();
    expect(screen.getByLabelText("Password").props.value).toBe(shown);
    expect(shown).toBe("gen2-20");
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.saveItem).toHaveBeenCalled());
    expect(fake.saveItem.mock.calls[0]![0].password).toBe(shown);
  });

  it("closing without using leaves the password alone and drops the generated value", async () => {
    await setup();
    await fireEvent.changeText(screen.getByLabelText("Password"), "keep");
    await fireEvent.press(screen.getByRole("button", { name: "Generate a password" }));
    await screen.findByTestId("generated");
    await fireEvent.press(screen.getByRole("button", { name: "Close generator" }));
    expect(screen.queryByTestId("generated")).toBeNull();
    expect(screen.getByLabelText("Password").props.value).toBe("keep");
    // Opened again, it makes a new value rather than showing the old one.
    await fireEvent.press(screen.getByRole("button", { name: "Generate a password" }));
    expect((await screen.findByTestId("generated")).props.children).toBe("gen2-20");
  });
});
