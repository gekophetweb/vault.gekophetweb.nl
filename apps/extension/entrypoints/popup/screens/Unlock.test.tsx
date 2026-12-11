import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PopupError, send } from "../../../src/messages";
import { Unlock } from "./Unlock";
import { popupState, stubPermissions } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);
let perms: ReturnType<typeof stubPermissions>;
const locked = () => popupState({ phase: "locked", email: "ann@example.com", userId: "u1" });

beforeEach(() => {
  sendMock.mockReset();
  sendMock.mockResolvedValue(undefined as never);
  perms = stubPermissions();
});

describe("Unlock", () => {
  it("shows the extension version", () => {
    render(<Unlock state={locked()} />);
    expect(screen.getByText(/^Version \S+$/)).toBeTruthy();
  });

  it("shows the email and submits unlock with the master password", async () => {
    const user = userEvent.setup();
    render(<Unlock state={locked()} />);
    expect(screen.getByText(/ann@example\.com/)).toBeTruthy();
    await user.type(screen.getByLabelText("Master password"), "hunter2!");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "unlock", password: "hunter2!" });
  });

  it("shows the wrong-password message", async () => {
    const user = userEvent.setup();
    sendMock.mockRejectedValue(new PopupError("wrong_password", "Wrong master password"));
    render(<Unlock state={locked()} />);
    await user.type(screen.getByLabelText("Master password"), "x");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Wrong master password.");
  });

  it("signs out", async () => {
    const user = userEvent.setup();
    sendMock.mockResolvedValue(0 as never);
    render(<Unlock state={locked()} />);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "signOut" }));
  });

  it("asks before signing out with unsynced changes, and keeps the session on no", async () => {
    const user = userEvent.setup();
    sendMock.mockResolvedValue(3 as never);
    render(<Unlock state={locked()} />);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alertdialog")).textContent).toContain("3 changes have not synced");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(sendMock).not.toHaveBeenCalledWith({ type: "signOut" });
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await user.click(await screen.findByRole("button", { name: "Sign out anyway" }));
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "signOut" }));
  });

  it("offers the access button when the permission is missing", async () => {
    perms.contains.mockResolvedValue(false);
    render(<Unlock state={{ ...locked(), server: "http://localhost:5173" }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Allow access to localhost:5173" })).toBeTruthy());
  });
});
