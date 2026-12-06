import { render, screen } from "@testing-library/react-native";
import { Text } from "react-native";

import { FakeSession } from "../test/fake-session";
import { SessionProvider, useSession } from "./session-context";

function Probe() {
  const { state } = useSession();
  return <Text>{state.phase}</Text>;
}

it("subscribes once, however often it renders, and follows the state", async () => {
  const fake = new FakeSession({ phase: "locked" });
  const subscribe = jest.spyOn(fake, "subscribe");
  const view = await render(
    <SessionProvider session={fake.asSession()}>
      <Probe />
    </SessionProvider>,
  );
  await view.rerender(
    <SessionProvider session={fake.asSession()}>
      <Probe />
    </SessionProvider>,
  );
  expect(screen.getByText("locked")).toBeTruthy();
  expect(subscribe).toHaveBeenCalledTimes(1);
});

it("refuses to run without a provider", async () => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  await expect(render(<Probe />)).rejects.toThrow("useSession needs a SessionProvider");
});
