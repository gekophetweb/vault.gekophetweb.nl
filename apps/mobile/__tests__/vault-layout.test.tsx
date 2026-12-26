import { act, fireEvent, render, screen } from "@testing-library/react-native";
import type { ReactNode } from "react";

import VaultLayout from "../app/(vault)/_layout";
import { FakeSession } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 40, bottom: 48, left: 0, right: 0 }) }));

let mockTabBar: { height?: number } = {};
// Tabs is replaced by a stub that renders the header's right button the layout configures.
jest.mock("expo-router", () => {
  const Tabs = ({ screenOptions }: { screenOptions: { headerRight: () => ReactNode; tabBarStyle: { height?: number } } }) => {
    mockTabBar = screenOptions.tabBarStyle;
    return screenOptions.headerRight();
  };
  Tabs.Screen = () => null;
  return { Tabs };
});

it("has a Lock button in the header that locks the vault", async () => {
  const fake = new FakeSession({ phase: "unlocked" });
  await render(
    <SessionProvider session={fake.asSession()}>
      <VaultLayout />
    </SessionProvider>,
  );
  await fireEvent.press(screen.getByRole("button", { name: "Lock" }));
  expect(fake.lock).toHaveBeenCalledTimes(1);
});

it("gives the tabs their height above the phone's navigation strip", async () => {
  await render(
    <SessionProvider session={new FakeSession({ phase: "unlocked" }).asSession()}>
      <VaultLayout />
    </SessionProvider>,
  );
  expect(mockTabBar.height).toBe(56 + 48);
});

it("shows the sync status next to the Lock button, and follows it", async () => {
  const fake = new FakeSession({ phase: "unlocked" });
  await render(
    <SessionProvider session={fake.asSession()}>
      <VaultLayout />
    </SessionProvider>,
  );
  expect(screen.getByLabelText("Sync status: Synced")).toBeTruthy();
  expect(screen.getByText("Synced")).toBeTruthy();
  const show = async (over: Partial<FakeSession["status"]>) => {
    fake.status = { ...fake.status, ...over };
    await act(async () => fake.changed());
  };
  await show({ syncing: true });
  expect(screen.getByLabelText("Sync status: Syncing")).toBeTruthy();
  await show({ syncing: false, offline: true, pending: 3 });
  expect(screen.getByLabelText("Sync status: Offline (3 pending)")).toBeTruthy();
  expect(screen.queryByText("Synced")).toBeNull();
  // Read out when moved to, not announced: a sync runs every minute.
  expect(screen.getByTestId("sync-pill").props.accessibilityLiveRegion).toBeUndefined();
  expect(screen.getByRole("button", { name: "Lock" })).toBeTruthy();
});
