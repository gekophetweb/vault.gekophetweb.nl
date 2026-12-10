import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import SpaceNewScreen from "../app/space-new";
import { FakeSession, coded } from "../src/test/fake-session";
import { SessionProvider } from "../src/ui/session-context";

const mockBack = jest.fn();
let mockParams: { kind?: string } = { kind: "vault" };
jest.mock("expo-router", () => ({ useRouter: () => ({ back: mockBack, push: jest.fn() }), useLocalSearchParams: () => mockParams }));

async function setup(kind: "vault" | "team") {
  mockParams = { kind };
  const fake = new FakeSession({ phase: "unlocked" });
  await render(
    <SessionProvider session={fake.asSession()}>
      <SpaceNewScreen />
    </SessionProvider>,
  );
  return fake;
}

const create = (name: string) => screen.getByRole("button", { name });

beforeEach(() => jest.clearAllMocks());

describe("new vault / new team", () => {
  it("empty name disables create", async () => {
    const fake = await setup("vault");
    expect(create("Create vault").props.accessibilityState.disabled).toBe(true);
    await fireEvent.changeText(screen.getByLabelText("Name"), "   ");
    expect(create("Create vault").props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(create("Create vault"));
    expect(fake.createVault).not.toHaveBeenCalled();
  });

  it("New vault creates and selects it", async () => {
    const fake = await setup("vault");
    await fireEvent.changeText(screen.getByLabelText("Name"), " Hobby ");
    await fireEvent.press(create("Create vault"));
    await waitFor(() => expect(fake.createVault).toHaveBeenCalledWith("Hobby"));
    expect(fake.setVaultChoice).toHaveBeenCalledWith("new-vault");
    expect(mockBack).toHaveBeenCalled();
    expect(fake.createTeam).not.toHaveBeenCalled();
  });

  it("New team creates and selects it", async () => {
    const fake = await setup("team");
    await fireEvent.changeText(screen.getByLabelText("Name"), "Crew");
    await fireEvent.press(create("Create team"));
    await waitFor(() => expect(fake.createTeam).toHaveBeenCalledWith("Crew"));
    expect(fake.setVaultChoice).toHaveBeenCalledWith("new-team");
    expect(mockBack).toHaveBeenCalled();
    expect(fake.createVault).not.toHaveBeenCalled();
  });

  it.each(["vault", "team"] as const)("limit error on %s shows the limit message and stays on the form", async (kind) => {
    const fake = await setup(kind);
    (kind === "vault" ? fake.createVault : fake.createTeam).mockRejectedValue(coded("limit", "limit reached"));
    await fireEvent.changeText(screen.getByLabelText("Name"), "Crew");
    await fireEvent.press(create(kind === "vault" ? "Create vault" : "Create team"));
    expect(await screen.findByText("You've reached the limit of 20 teams and vaults.")).toBeTruthy();
    expect(mockBack).not.toHaveBeenCalled();
    expect(fake.setVaultChoice).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Name").props.value).toBe("Crew");
  });
});
