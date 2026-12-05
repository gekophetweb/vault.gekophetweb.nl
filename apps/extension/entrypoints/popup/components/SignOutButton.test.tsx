import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PopupError, send } from "../../../src/messages";
import { SignOutButton } from "./SignOutButton";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

let pending: number | Error;
beforeEach(() => {
  pending = 0;
  sendMock.mockReset();
  sendMock.mockImplementation(async (req) => {
    if (req.type === "pendingCount") {
      if (pending instanceof Error) throw pending;
      return pending as never;
    }
    return undefined as never;
  });
});

describe("SignOutButton", () => {
  it("signs out at once when nothing is waiting to sync", async () => {
    const user = userEvent.setup();
    render(<SignOutButton className="btn" />);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "signOut" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks inside the popup, never with window.confirm, and Cancel keeps the session", async () => {
    const user = userEvent.setup();
    pending = 2;
    const confirm = vi.spyOn(window, "confirm");
    render(<SignOutButton className="btn" />);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Sign out with unsynced changes?" });
    expect(dialog.textContent).toContain("2 changes have not synced yet");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(sendMock).not.toHaveBeenCalledWith({ type: "signOut" });
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("signs out after 'Sign out anyway'", async () => {
    const user = userEvent.setup();
    pending = 1;
    render(<SignOutButton className="btn" />);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alertdialog")).textContent).toContain("1 change has not synced yet");
    await user.click(screen.getByRole("button", { name: "Sign out anyway" }));
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "signOut" }));
  });

  it("says so when the unsynced check fails, and does not sign out", async () => {
    const user = userEvent.setup();
    pending = new PopupError("network", "offline");
    render(<SignOutButton className="btn" />);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Could not sign out:/);
    expect(sendMock).not.toHaveBeenCalledWith({ type: "signOut" });
    expect((screen.getByRole("button", { name: "Sign out" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
