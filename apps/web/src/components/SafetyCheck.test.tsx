import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CheckSession } from "@vault/vault-client";
import { SafetyCheck } from "./SafetyCheck";

const GROUPS = Array.from({ length: 6 }, (_, i) => String(10000 + i * 111));

/** A session that asks `asks[0]`, then `asks[1]` ... after each miss, and accepts `GROUPS[i]` for group i. */
function fakeSession(asks: number[][] = [[2, 4], [0, 1, 3, 5], Array.from({ length: 6 }, (_, i) => i)]) {
  let level = 0;
  const session = {
    groups: GROUPS,
    qr: "vault-safety:test",
    get ask() {
      return asks[level]!;
    },
    submit: vi.fn(async (typed: readonly string[]) => {
      const ok = typed.every((t, i) => t === GROUPS[asks[level]![i]!]);
      if (!ok) level = Math.min(level + 1, asks.length - 1);
      return ok;
    }),
    submitQr: vi.fn(async () => true),
  };
  return session satisfies CheckSession;
}

/** From the first step (the own number) to the inputs for the other person's groups. */
async function toInputs(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Next: type their groups" }));
}

describe("SafetyCheck", () => {
  it("shows the own code (6 groups) and a QR code first, then one input per asked group without them, labelled by position", async () => {
    const user = userEvent.setup();
    render(<SafetyCheck session={fakeSession()} otherName="b@example.com" onPassed={() => {}} />);
    for (const g of GROUPS) expect(screen.getByText(g)).toBeTruthy();
    expect(await screen.findByRole("img", { name: /QR code/ })).toBeTruthy();
    expect(screen.queryByLabelText(/^Group d+$/)).toBeNull();
    await toInputs(user);
    // The own number is gone while typing: the digits can't be copied from this screen.
    for (const g of GROUPS) expect(screen.queryByText(g)).toBeNull();
    expect(screen.queryByRole("img", { name: /QR code/ })).toBeNull();
    expect(screen.getByLabelText("Group 3")).toBeTruthy();
    expect(screen.getByLabelText("Group 5")).toBeTruthy();
    expect(screen.queryByLabelText("Group 1")).toBeNull();
    expect(screen.getAllByText(/b@example\.com/).length).toBeGreaterThan(0);
  });

  it("has no 'they match' button: passing is only by typing the digits", () => {
    render(<SafetyCheck session={fakeSession()} otherName="b@example.com" onPassed={() => {}} />);
    expect(screen.queryByRole("button", { name: /match/i })).toBeNull();
  });

  it("calls onPassed after the right digits", async () => {
    const onPassed = vi.fn();
    const user = userEvent.setup();
    render(<SafetyCheck session={fakeSession()} otherName="b@example.com" onPassed={onPassed} />);
    await toInputs(user);
    await user.type(screen.getByLabelText("Group 3"), GROUPS[2]!);
    await user.type(screen.getByLabelText("Group 5"), GROUPS[4]!);
    await user.click(screen.getByRole("button", { name: "Check" }));
    await waitFor(() => expect(onPassed).toHaveBeenCalledTimes(1));
  });

  it("a miss shows the exact copy and asks for more groups", async () => {
    const onPassed = vi.fn();
    const user = userEvent.setup();
    render(<SafetyCheck session={fakeSession()} otherName="b@example.com" onPassed={onPassed} />);
    await toInputs(user);
    await user.type(screen.getByLabelText("Group 3"), "00000");
    await user.type(screen.getByLabelText("Group 5"), "00000");
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Those digits don't match. Ask again — you'll be asked for more groups.",
    );
    expect(onPassed).not.toHaveBeenCalled();
    expect(screen.getAllByLabelText(/^Group \d+$/)).toHaveLength(4);
    expect(screen.getByLabelText("Group 6")).toBeTruthy();
  });

  it("at 6 groups the admin side adds: don't confirm, remove and invite again", async () => {
    const user = userEvent.setup();
    const session = fakeSession([[0, 1], Array.from({ length: 6 }, (_, i) => i)]);
    const { rerender } = render(<SafetyCheck session={session} otherName="b@example.com" admin onPassed={() => {}} />);
    await toInputs(user);
    const hint = "If they still don't match, don't confirm: remove them and invite them again.";
    expect(screen.queryByText(hint)).toBeNull();
    await user.type(screen.getByLabelText("Group 1"), "00000");
    await user.type(screen.getByLabelText("Group 2"), "00000");
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText(hint)).toBeTruthy();
    expect(screen.getAllByLabelText(/^Group \d+$/)).toHaveLength(6);
    rerender(<SafetyCheck session={session} otherName="b@example.com" onPassed={() => {}} />);
    expect(screen.queryByText(hint)).toBeNull();
  });

  it("'Show my number again' goes back to the own number and clears what was typed", async () => {
    const user = userEvent.setup();
    render(<SafetyCheck session={fakeSession()} otherName="b@example.com" onPassed={() => {}} />);
    await toInputs(user);
    await user.type(screen.getByLabelText("Group 3"), "123");
    await user.click(screen.getByRole("button", { name: "Show my number again" }));
    for (const g of GROUPS) expect(screen.getByText(g)).toBeTruthy();
    expect(screen.queryByLabelText("Group 3")).toBeNull();
    await toInputs(user);
    expect((screen.getByLabelText("Group 3") as HTMLInputElement).value).toBe("");
  });

  it("after a pass the own number shows again, for the other person to read", async () => {
    const user = userEvent.setup();
    render(<SafetyCheck session={fakeSession()} otherName="b@example.com" onPassed={() => {}} />);
    await toInputs(user);
    await user.type(screen.getByLabelText("Group 3"), GROUPS[2]!);
    await user.type(screen.getByLabelText("Group 5"), GROUPS[4]!);
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText("Checked: the number matches.")).toBeTruthy();
    for (const g of GROUPS) expect(screen.getByText(g)).toBeTruthy();
  });

  it("shows a thrown error", async () => {
    const session = fakeSession();
    session.submit.mockRejectedValueOnce(new Error("boom"));
    const user = userEvent.setup();
    render(<SafetyCheck session={session} otherName="b@example.com" onPassed={() => {}} />);
    await toInputs(user);
    await user.type(screen.getByLabelText("Group 3"), "1");
    await user.type(screen.getByLabelText("Group 5"), "1");
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
  });
});
