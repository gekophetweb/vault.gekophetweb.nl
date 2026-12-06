import { fireEvent, render, screen } from "@testing-library/react-native";

import SelfTestScreen from "../app/self-test";
import { runVectors } from "../src/selftest/vectors";

jest.mock("../src/selftest/vectors", () => ({ runVectors: jest.fn() }));

it("runs the vectors and lists the failures", async () => {
  jest.mocked(runVectors).mockResolvedValue([
    { suite: "kdf", index: 0, ok: true, ms: 1500 },
    { suite: "kdf", index: 1, ok: false, error: "masterKey: got x, expected y", ms: 1500 },
    { suite: "totp", index: 0, ok: true, ms: 2 },
  ]);
  await render(<SelfTestScreen />);
  await fireEvent.press(screen.getByTestId("selftest-run"));
  expect(await screen.findByTestId("selftest-summary")).toHaveTextContent("2 passed, 1 failed");
  expect(screen.getByTestId("selftest-timing")).toHaveTextContent(/KDF vectors 3\.00 s/);
  expect(screen.getByText("kdf #1: masterKey: got x, expected y")).toBeTruthy();
});
