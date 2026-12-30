import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PopupError, send } from "../../../src/messages";
import { VaultSettings } from "./VaultSettings";
import { popupState } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

beforeEach(() => {
  sendMock.mockReset();
  sendMock.mockResolvedValue(undefined as never);
});

const state = () =>
  popupState({
    phase: "unlocked",
    vaults: [
      { id: "personal", name: "My vault", kind: "main" },
      { id: "p1", name: "Archive", kind: "personal" },
      { id: "t1", name: "Team Blue", kind: "team" },
    ],
  });

describe("VaultSettings", () => {
  // Security audit 2026-12-28, thirteenth round: "(since …)" tells two of the same name apart, and isn't part of the name.
  it("the name to change is the vault's own, not the one that tells it apart", () => {
    const st = state();
    st.vaults[1] = { id: "p1", name: "(since 2026-12-12) Archive", ownName: "Archive", kind: "personal" };
    render(<VaultSettings state={st} id="p1" onBack={() => {}} />);
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("Archive");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save name" }).disabled).toBe(true);
  });

  it("renames the vault", async () => {
    const user = userEvent.setup();
    render(<VaultSettings state={state()} id="p1" onBack={() => {}} />);
    const save = screen.getByRole("button", { name: "Save name" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    const field = screen.getByLabelText("Name");
    await user.clear(field);
    await user.type(field, " Old stuff ");
    await user.click(save);
    expect(sendMock).toHaveBeenCalledWith({ type: "renameVault", id: "p1", name: "Old stuff" });
    expect((await screen.findByRole("status")).textContent).toBe("Name saved.");
  });

  it("deletes the vault with the master password, asking for the 2FA code when the server wants it", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    sendMock.mockRejectedValueOnce(new PopupError("totp_required", "TOTP required"));
    render(<VaultSettings state={state()} id="p1" onBack={onBack} />);
    const del = screen.getByRole("button", { name: "Delete vault" });
    expect((del as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByLabelText("Master password"), "pw");
    await user.click(del);
    expect(sendMock).toHaveBeenLastCalledWith({ type: "deleteVault", id: "p1", password: "pw" });
    expect((await screen.findByRole("alert")).textContent).toBe("Enter the 6-digit code from your authenticator app.");
    expect(onBack).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Code from your authenticator app"), "123 456");
    await user.click(screen.getByRole("button", { name: "Delete vault" }));
    expect(sendMock).toHaveBeenLastCalledWith({ type: "deleteVault", id: "p1", password: "pw", totpCode: "123456" });
    await waitFor(() => expect(onBack).toHaveBeenCalled());
  });

  it("shows a wrong password", async () => {
    const user = userEvent.setup();
    sendMock.mockRejectedValueOnce(new PopupError("wrong_password", "Wrong master password"));
    render(<VaultSettings state={state()} id="p1" onBack={() => {}} />);
    await user.type(screen.getByLabelText("Master password"), "nope");
    await user.click(screen.getByRole("button", { name: "Delete vault" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Wrong master password.");
  });

  it("offers nothing for My vault, a team or a vault that is gone", () => {
    for (const id of ["personal", "t1", "gone"]) {
      const { unmount } = render(<VaultSettings state={state()} id={id} onBack={() => {}} />);
      expect(screen.getByText("This vault is no longer available.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Delete vault" })).toBeNull();
      unmount();
    }
  });
});
