import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import VaultScreen from "../app/(vault)/index";
import TeamCheckScreen from "../app/team-check";
import { deliverScan } from "../src/scan-channel";
import { FakeSession, coded, fakeGuard } from "../src/test/fake-session";
import { ClipboardProvider } from "../src/ui/clipboard-context";
import { SessionProvider } from "../src/ui/session-context";

const mockPush = jest.fn();
const mockBack = jest.fn();
let mockParams: { team?: string; reconfirm?: string } = { team: "t1" };
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock("expo-router", () => ({
  useNavigation: () => ({ isFocused: () => true }),
  useRouter: () => ({ push: mockPush, back: mockBack }),
  useLocalSearchParams: () => mockParams,
}));

const WRONG = "Those digits don't match. Ask again — you'll be asked for more groups.";
const CONFLICT = "This team's member list doesn't match on your devices — check again with an admin";

function check(fake: FakeSession, over: Partial<FakeSession["teamCheck"]> = {}) {
  const ask = { current: [2, 7] as readonly number[] };
  const c = {
    ...fake.teamCheck,
    submit: jest.fn(async (typed: readonly string[]) => {
      if (typed.join(",") === "30002,30007") return true;
      ask.current = [0, 1, 2, 3];
      return false;
    }),
    submitQr: jest.fn(async (p: string) => p === "qr-theirs"),
    ...over,
  };
  // `ask` follows the session, as the real one does after a miss.
  Object.defineProperty(c, "ask", { get: () => ask.current, enumerable: true });
  fake.teamCheck = c;
  return c;
}

async function setup(over: Partial<FakeSession["teamCheck"]> = {}) {
  mockParams = { team: "t1" };
  const fake = new FakeSession({ phase: "unlocked" });
  const c = check(fake, over);
  await render(
    <SessionProvider session={fake.asSession()}>
      <TeamCheckScreen />
    </SessionProvider>,
  );
  await screen.findByText("Check with an admin of Crew");
  return { fake, c };
}

/** From the own number to the inputs for the admin's groups. */
const next = () => fireEvent.press(screen.getByRole("button", { name: "Next: type their groups" }));

beforeEach(() => jest.clearAllMocks());

describe("team-check screen", () => {
  it("shows this device's number and asks for as many groups as the session says", async () => {
    const { fake } = await setup();
    expect(fake.startTeamCheck).toHaveBeenCalledWith("t1");
    expect(screen.getByText("10000")).toBeTruthy();
    expect(screen.getByText("10011")).toBeTruthy();
    expect(screen.queryByLabelText("Group 3")).toBeNull();
    await next();
    // The own number is gone while typing: the digits can't be copied from this screen.
    expect(screen.queryByText("10000")).toBeNull();
    expect(screen.getByLabelText("Group 3")).toBeTruthy();
    expect(screen.getByLabelText("Group 8")).toBeTruthy();
    expect(screen.queryByLabelText("Group 1")).toBeNull();
    // No way through but the digits or the other device's QR.
    expect(screen.queryByRole("button", { name: /match/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Check" }).props.accessibilityState.disabled).toBe(true);
  });

  it("passes on the right digits (whitespace ignored)", async () => {
    const { c } = await setup();
    await next();
    await fireEvent.changeText(screen.getByLabelText("Group 3"), " 30002 ");
    await fireEvent.changeText(screen.getByLabelText("Group 8"), "30 007");
    await fireEvent.press(screen.getByRole("button", { name: "Check" }));
    await waitFor(() => expect(c.submit).toHaveBeenCalledWith(["30002", "30007"]));
    expect(await screen.findByText("Checked: the number matches.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Done" }));
    expect(mockBack).toHaveBeenCalled();
  });

  it("a miss says so and asks for more groups, with empty fields", async () => {
    await setup();
    await next();
    await fireEvent.changeText(screen.getByLabelText("Group 3"), "11111");
    await fireEvent.changeText(screen.getByLabelText("Group 8"), "22222");
    await fireEvent.press(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText(WRONG)).toBeTruthy();
    for (const n of [1, 2, 3, 4]) expect(screen.getByLabelText(`Group ${n}`).props.value).toBe("");
    expect(screen.queryByLabelText("Group 8")).toBeNull();
  });

  it("scans the other device's QR through the existing camera screen and passes on a match", async () => {
    const { c } = await setup();
    await next();
    await fireEvent.press(screen.getByRole("button", { name: "Scan their QR code" }));
    expect(mockPush).toHaveBeenCalledWith({ pathname: "/scan", params: { purpose: "check" } });
    let answer: ReturnType<typeof deliverScan> = null;
    await act(async () => {
      answer = deliverScan("qr-theirs");
    });
    expect(answer).toEqual({ ok: true });
    await waitFor(() => expect(c.submitQr).toHaveBeenCalledWith("qr-theirs"));
    expect(await screen.findByText("Checked: the number matches.")).toBeTruthy();
  });

  it("a scanned QR that doesn't match is a miss", async () => {
    await setup();
    await act(async () => {
      deliverScan("qr-other");
    });
    expect(await screen.findByText(WRONG)).toBeTruthy();
  });

  it("'Show my number again' goes back to the own number and clears what was typed", async () => {
    await setup();
    await next();
    await fireEvent.changeText(screen.getByLabelText("Group 3"), "123");
    await fireEvent.press(screen.getByRole("button", { name: "Show my number again" }));
    expect(screen.getByText("10000")).toBeTruthy();
    expect(screen.queryByLabelText("Group 3")).toBeNull();
    await next();
    expect(screen.getByLabelText("Group 3").props.value).toBe("");
  });

  it("shows why a check can't start", async () => {
    mockParams = { team: "t1" };
    const fake = new FakeSession({ phase: "unlocked" });
    fake.startTeamCheck.mockRejectedValue(coded("signed_rosters_off", "Checking with an admin isn't on yet"));
    await render(
      <SessionProvider session={fake.asSession()}>
        <TeamCheckScreen />
      </SessionProvider>,
    );
    expect(await screen.findByText(/Checking with an admin isn't on yet/)).toBeTruthy();
  });
});

describe("team-check screen: the member's side of a re-confirm (new account key)", () => {
  async function open(admins: { userId: string; label: string }[]) {
    mockParams = { team: "t1", reconfirm: "1" };
    const fake = new FakeSession({ phase: "unlocked" });
    fake.reconfirmAdminList = admins;
    const c = check(fake, { adminLabel: admins[0]?.label ?? "", reconfirm: true });
    await render(
      <SessionProvider session={fake.asSession()}>
        <TeamCheckScreen />
      </SessionProvider>,
    );
    return { fake, c };
  }

  it("with one admin, starts at once: shows the code, nothing about trusting the admin, and passes on their digits", async () => {
    const { fake, c } = await open([{ userId: "u1", label: "ann@example.com" }]);
    await screen.findByText("Check with ann@example.com");
    expect(fake.reconfirmAdmins).toHaveBeenCalledWith("t1");
    expect(fake.startReconfirmCheck).toHaveBeenCalledWith("t1", "u1");
    expect(fake.startTeamCheck).not.toHaveBeenCalled();
    expect(screen.queryByText(/becomes the admin you trust/)).toBeNull();
    expect(screen.getByText(/checks again on their device/)).toBeTruthy();
    expect(screen.getByText("10000")).toBeTruthy();
    await next();
    await fireEvent.changeText(screen.getByLabelText("Group 3"), "30002");
    await fireEvent.changeText(screen.getByLabelText("Group 8"), "30007");
    await fireEvent.press(screen.getByRole("button", { name: "Check" }));
    await waitFor(() => expect(c.submit).toHaveBeenCalledWith(["30002", "30007"]));
    expect(await screen.findByText("Checked: the number matches.")).toBeTruthy();
  });

  it("with more admins, asks which one first", async () => {
    const { fake } = await open([
      { userId: "u1", label: "ann@example.com" },
      { userId: "u2", label: "bo@example.com" },
    ]);
    await fireEvent.press(await screen.findByRole("button", { name: "Check with bo@example.com" }));
    expect(fake.startReconfirmCheck).toHaveBeenCalledWith("t1", "u2");
    expect(await screen.findByText("10000")).toBeTruthy();
  });

  it("says so when no admin can check", async () => {
    await open([]);
    expect(await screen.findByText(/No admin of this team can check your new key/)).toBeTruthy();
  });
});

describe("vault list: teams waiting for a check", () => {
  async function list(awaiting: FakeSession["awaiting"], reconfirmWait: FakeSession["reconfirmWait"] = []) {
    const fake = new FakeSession({ phase: "unlocked" });
    fake.awaiting = awaiting;
    fake.reconfirmWait = reconfirmWait;
    await render(
      <SessionProvider session={fake.asSession()}>
        <ClipboardProvider guard={fakeGuard() as never}>
          <VaultScreen />
        </ClipboardProvider>
      </SessionProvider>,
    );
    return fake;
  }

  it("lists waiting and conflict teams, each with Check now opening team-check", async () => {
    await list([
      { id: "t1", name: "Crew", trustState: "waiting_check", admin: "an admin of Crew" },
      { id: "t2", name: "A team", trustState: "conflict", admin: "an admin of this team" },
    ]);
    expect(screen.getByText("Waiting for your check with an admin of Crew")).toBeTruthy();
    expect(screen.getByText(CONFLICT)).toBeTruthy();
    const buttons = screen.getAllByRole("button", { name: "Check now" });
    expect(buttons).toHaveLength(2);
    await fireEvent.press(buttons[1]!);
    expect(mockPush).toHaveBeenCalledWith({ pathname: "/team-check", params: { team: "t2" } });
  });

  it("lists a team waiting for an admin to check the new key, with Check with an admin opening its re-confirm", async () => {
    await list([], [{ id: "t5", name: "Crew" }]);
    expect(screen.getByText("Crew")).toBeTruthy();
    expect(screen.getByText("Waiting for an admin to check your new key")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Check with an admin" }));
    expect(mockPush).toHaveBeenCalledWith({ pathname: "/team-check", params: { team: "t5", reconfirm: "1" } });
  });

  it("a team closed at another admin's hand-over that still waits for their re-confirm offers both checks", async () => {
    await list([{ id: "t6", name: "A team", trustState: "waiting_check", admin: "b@example.com" }], [{ id: "t6", name: "A team" }]);
    expect(screen.getByText("Waiting for your check with b@example.com")).toBeTruthy();
    expect(screen.getByText("Waiting for an admin to check your new key")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Check with an admin" }));
    expect(mockPush).toHaveBeenCalledWith({ pathname: "/team-check", params: { team: "t6", reconfirm: "1" } });
  });

  it("lists a team that can't be verified here with its line and no Check now (R37)", async () => {
    await list([{ id: "t3", name: "A team", trustState: "unverifiable", admin: "" }]);
    expect(screen.getByText("This team's key or member list can't be verified on this device.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    expect(screen.queryByText(/Waiting for your check/)).toBeNull();
  });

  it("shows nothing when no team waits", async () => {
    await list([]);
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
  });
});
