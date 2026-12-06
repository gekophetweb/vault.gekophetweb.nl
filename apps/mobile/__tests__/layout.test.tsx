import { render, screen } from "@testing-library/react-native";

import RootLayout from "../app/_layout";

it("shows the placeholder Vault screen", async () => {
  await render(<RootLayout />);
  expect(screen.getByText("Vault")).toBeTruthy();
});
