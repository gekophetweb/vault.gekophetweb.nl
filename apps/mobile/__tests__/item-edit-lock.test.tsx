import { act, fireEvent, screen } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import { router } from "expo-router";
import { Text } from "react-native";

import RootLayout from "../app/_layout";
import ItemEditScreen from "../app/item/edit";
import { FakeSession } from "../src/test/fake-session";

// The real expo-router with the real layout and its guards; only the session and its platform parts are fakes.
const mockSession: { current: FakeSession | null } = { current: null };
jest.mock("../src/session", () => ({ MobileSession: jest.fn(() => mockSession.current) }));
jest.mock("../src/storage", () => ({ FileVaultStorage: jest.fn() }));
jest.mock("../src/platform/settings", () => ({ FileSettings: jest.fn() }));
jest.mock("../src/platform/expo-fs", () => ({ ExpoFs: jest.fn(() => ({ documentRoot: "file:///docs" })) }));
jest.mock("../src/platform/expo-secrets", () => ({ ExpoSecrets: jest.fn() }));
jest.mock("expo-screen-capture", () => ({ preventScreenCaptureAsync: jest.fn(async () => {}) }));
jest.mock("../src/platform/expo-clipboard", () => ({ createClipboardGuard: jest.fn(() => ({ copy: jest.fn(), onForeground: jest.fn(async () => {}), clearNow: jest.fn(async () => {}) })) }));
jest.mock("expo-device", () => ({ modelName: "Pixel 8" }));
jest.mock("expo-clipboard", () => ({ getStringAsync: jest.fn() }));
jest.mock("expo-image-picker", () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock("expo-camera", () => ({ scanFromURLAsync: jest.fn(), CameraView: () => null, useCameraPermissions: jest.fn() }));
jest.mock("@vault/core", () => ({ parseTotpInput: jest.fn(), toOtpauthUri: jest.fn(), newItemPayload: (x: unknown) => x }));

it("drops the half-filled form when the vault locks: after the unlock it opens empty", async () => {
  mockSession.current = new FakeSession({ phase: "unlocked", email: "a@b.nl" });
  const fake = mockSession.current;
  await renderRouter({
    _layout: RootLayout,
    unlock: () => <Text>unlock screen</Text>,
    "sign-in": () => <Text>sign-in screen</Text>,
    "(vault)/index": () => <Text>vault screen</Text>,
    "item/[id]": () => <Text>item screen</Text>,
    "item/edit": ItemEditScreen,
    scan: () => <Text>scan screen</Text>,
    "self-test": () => <Text>self-test screen</Text>,
  });
  await act(() => router.push("/item/edit"));
  await fireEvent.changeText(screen.getByLabelText("Password"), "secret-draft");
  expect(screen.getByLabelText("Password").props.value).toBe("secret-draft");

  await act(() => fake.set({ phase: "locked" }));
  expect(screen.getByText("unlock screen")).toBeTruthy();
  expect(screen.queryByLabelText("Password")).toBeNull();

  await act(() => fake.set({ phase: "unlocked" }));
  await act(() => router.push("/item/edit"));
  expect(screen.getByLabelText("Password").props.value).toBe("");
});
