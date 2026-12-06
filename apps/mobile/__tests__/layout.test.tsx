import { screen } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";

import RootLayout from "../app/_layout";
import HomeScreen from "../app/index";

it("shows the placeholder Vault screen, with the self-test link in development", async () => {
  await renderRouter({ _layout: RootLayout, index: HomeScreen, "self-test": () => null });
  expect(screen.getByText("Vault")).toBeTruthy();
  expect(screen.getByText("Crypto self-test")).toBeTruthy();
});
