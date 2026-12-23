import { render, screen } from "@testing-library/react-native";

import RootLayout from "../app/_layout";
import type { SessionState } from "../src/session";
import { BASE_STATE, FakeSession } from "../src/test/fake-session";

// Fast tests: expo-router's Stack is replaced by a list of the screens whose guards are open, so no router
// (and none of its slow set-up) runs. Which screen the router then shows first is its own behaviour.
const mockSession: { current: FakeSession | null } = { current: null };
jest.mock("../src/session", () => ({ MobileSession: jest.fn(() => mockSession.current) }));
jest.mock("../src/storage", () => ({ FileVaultStorage: jest.fn() }));
jest.mock("../src/platform/settings", () => ({ FileSettings: jest.fn() }));
jest.mock("../src/platform/expo-fs", () => ({ ExpoFs: jest.fn(() => ({ documentRoot: "file:///docs" })) }));
jest.mock("../src/platform/expo-secrets", () => ({ ExpoSecrets: jest.fn() }));
jest.mock("../src/platform/uptime", () => ({ uptime: () => 4242 }));
jest.mock("../src/platform/expo-clipboard", () => ({ createClipboardGuard: jest.fn(() => ({ copy: jest.fn(), onForeground: jest.fn(async () => {}), clearNow: jest.fn(async () => {}) })) }));
jest.mock("expo-device", () => ({ modelName: "Pixel 8" }));
jest.mock("expo-constants", () => ({ expoConfig: { extra: { devHttp: true } } }));
jest.mock("expo-status-bar", () => ({ StatusBar: () => null }));
jest.mock("expo-router", () => {
  const { Text: T } = jest.requireActual("react-native");
  const { Children, isValidElement } = jest.requireActual("react");
  // Walks the children: a Protected whose guard is false hides everything below it.
  const walk = (children: unknown): string[] =>
    Children.toArray(children).flatMap((c: object) => {
      if (!isValidElement(c)) return [];
      const el = c as { props: { name?: string; guard?: boolean; children?: unknown } };
      if (el.props.guard !== undefined) return el.props.guard ? walk(el.props.children) : [];
      return el.props.name ? [el.props.name] : [];
    });
  const Stack = ({ children }: { children: unknown }) => <T testID="screens">{walk(children).join(",")}</T>;
  Stack.Protected = () => null;
  Stack.Screen = () => null;
  return { Stack };
});

// The layout builds its session once per module, like the app: one fake for every test, its state reset each time.
async function screens(patch: Partial<SessionState>): Promise<string | null> {
  mockSession.current ??= new FakeSession();
  mockSession.current.set({ ...BASE_STATE, ...patch });
  await render(<RootLayout />);
  return screen.queryByTestId("screens")?.props.children ?? null;
}

it("shows only the sign-in screen when signed out", async () => {
  expect(await screens({ phase: "anon" })).toBe("sign-in");
});

it("shows only the unlock screen when locked", async () => {
  expect(await screens({ phase: "locked" })).toBe("unlock");
});

it("shows the vault when unlocked, with the self-test route in development builds only", async () => {
  expect(await screens({ phase: "unlocked" })).toBe("(vault),item/[id],item/edit,scan,team-check,space-new,space-settings,feedback,self-test");
});

it("shows a splash and no screens while loading", async () => {
  expect(await screens({ phase: "loading" })).toBeNull();
});

it("builds the session once from the device's model, the dev-http flag and the time since boot", async () => {
  await screens({ phase: "anon" });
  const { MobileSession } = jest.requireMock("../src/session");
  expect(MobileSession).toHaveBeenCalledTimes(1);
  expect(MobileSession.mock.calls[0][0]).toMatchObject({ deviceName: "Pixel 8", allowDevHttp: true });
  // The auto-lock runs on the time since boot, not on the clock anyone can set.
  expect(MobileSession.mock.calls[0][0].uptime()).toBe(4242);
});

