import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { send, type RefusedRow } from "../../../src/messages";
import { Refused } from "./Refused";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);
beforeEach(() => void sendMock.mockReset().mockResolvedValue(undefined as never));

const row = (id: string, over: Partial<RefusedRow> = {}): RefusedRow => ({
  id, vault: "t1", vaultName: "Team: Ops", kind: "item", name: "Bank", trashed: false, canSave: true, message: "Storage is full", at: "2026-12-27T10:00:00.000Z", ...over,
});

it("lists each change with its vault, the trash and the reason, and saves it again", async () => {
  render(<Refused changes={[row("a", { trashed: true }), row("b", { name: null, canSave: false })]} more={3} />);
  const [first, second] = screen.getAllByRole("listitem");
  expect(first!.textContent).toMatch(/Bank.*Team: Ops.*In the trash.*Storage is full/);
  expect(second!.textContent).toMatch(/An item/);
  expect(within(second!).queryByRole("button", { name: /Save again/ })).toBeNull();
  expect(screen.getByText(/3 more/)).toBeTruthy();
  await userEvent.click(within(first!).getByRole("button", { name: /Save again/ }));
  expect(sendMock).toHaveBeenCalledWith({ type: "saveRefused", vault: "t1", id: "a" });
});

it("Discard asks first", async () => {
  render(<Refused changes={[row("a")]} more={0} />);
  await userEvent.click(screen.getByRole("button", { name: /Discard/ }));
  expect(sendMock).not.toHaveBeenCalled();
  expect(screen.getByText(/only good copy/)).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Keep it" }));
  expect(screen.queryByText(/only good copy/)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /Discard/ }));
  await userEvent.click(screen.getByRole("button", { name: "Discard for good" }));
  expect(sendMock).toHaveBeenCalledWith({ type: "discardRefused", vault: "t1", id: "a" });
});

it("says why when it fails, and shows nothing without changes", async () => {
  sendMock.mockRejectedValue(new Error("The vault is locked"));
  const { rerender, container } = render(<Refused changes={[row("a")]} more={0} />);
  await userEvent.click(screen.getByRole("button", { name: /Save again/ }));
  expect((await screen.findByRole("alert")).textContent).toContain("The vault is locked");
  rerender(<Refused changes={[]} more={0} />);
  expect(container.textContent).toBe("");
});
