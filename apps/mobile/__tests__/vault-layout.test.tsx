import { fireEvent, render, screen } from "@testing-library/react-native";
import type { ReactNode } from "react";

import VaultLayout from "../app/(vault)/_layout";
import { FakeSession } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

// Tabs is replaced by a stub that renders the header's right button the layout configures.
jest.mock("expo-router", () => {
  const Tabs = ({ screenOptions }: { screenOptions: { headerRight: () => ReactNode } }) => screenOptions.headerRight();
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
