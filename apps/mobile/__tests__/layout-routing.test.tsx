import { act, screen } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import { Text } from "react-native";

import RootLayout from "../app/_layout";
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

const page = (name: string) => () => <Text>{name}</Text>;

it("leads from the vault to the unlock screen when the session locks, and back", async () => {
  mockSession.current = new FakeSession({ phase: "unlocked", email: "a@b.nl" });
  const fake = mockSession.current;
  await renderRouter({
    _layout: RootLayout,
    "sign-in": page("sign-in screen"),
    unlock: page("unlock screen"),
    "(vault)/index": page("vault screen"),
    "item/[id]": page("item screen"),
    "item/edit": page("edit screen"),
    scan: page("scan screen"),
    "self-test": page("self-test screen"),
  });
  expect(screen.getByText("vault screen")).toBeTruthy();

  await act(() => fake.set({ phase: "locked" }));
  expect(screen.getByText("unlock screen")).toBeTruthy();
  expect(screen).toHavePathname("/unlock");
  expect(screen.queryByText("vault screen")).toBeNull();

  await act(() => fake.set({ phase: "unlocked" }));
  expect(screen.getByText("vault screen")).toBeTruthy();

  await act(() => fake.set({ phase: "anon" }));
  expect(screen.getByText("sign-in screen")).toBeTruthy();
});
