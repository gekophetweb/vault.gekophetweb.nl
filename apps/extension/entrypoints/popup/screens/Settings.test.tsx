import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { send } from "../../../src/messages";
import { Settings } from "./Settings";
import { popupState } from "./test-helpers";

vi.mock("../../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

beforeEach(() => {
  sendMock.mockReset();
  sendMock.mockResolvedValue(undefined as never);
});

describe("Settings", () => {
  const state = () => popupState({ phase: "unlocked", autoLockMinutes: 15 });

  it("offers the auto-lock choices and sends the pick", async () => {
    const user = userEvent.setup();
    render(<Settings state={state()} onBack={() => {}} />);
    const select = screen.getByLabelText("Lock the vault when idle");
    expect((select as HTMLSelectElement).value).toBe("15");
    expect([...(select as HTMLSelectElement).options].map((o) => o.text)).toEqual([
      "After 1 minute", "After 5 minutes", "After 15 minutes", "After 1 hour", "Never",
    ]);
    await user.selectOptions(select, "5");
    expect(sendMock).toHaveBeenCalledWith({ type: "setAutoLock", minutes: 5 });
  });

  it("locks now and signs out", async () => {
    const user = userEvent.setup();
    render(<Settings state={state()} onBack={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Lock now" }));
    expect(sendMock).toHaveBeenCalledWith({ type: "lock" });
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "signOut" }));
  });

  it("asks before signing out with unsynced changes, and keeps the session on no", async () => {
    const user = userEvent.setup();
    sendMock.mockResolvedValue(1 as never);
    render(<Settings state={state()} onBack={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alertdialog")).textContent).toContain("1 change has not synced");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(sendMock).not.toHaveBeenCalledWith({ type: "signOut" });
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await user.click(await screen.findByRole("button", { name: "Sign out anyway" }));
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith({ type: "signOut" }));
  });

  it("links to the web vault and goes back", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    render(<Settings state={state()} onBack={onBack} />);
    expect(screen.getByRole("link", { name: "Open web vault" }).getAttribute("href")).toBe("https://vault.gekophetweb.nl/vault");
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalled();
  });
});
