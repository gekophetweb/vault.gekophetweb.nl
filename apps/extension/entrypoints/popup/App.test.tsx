import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { send } from "../../src/messages";
import { App } from "./App";
import { popupState, stubPermissions } from "./screens/test-helpers";

vi.mock("../../src/messages", async (orig) => ({ ...(await orig<object>()), send: vi.fn() }));
const sendMock = vi.mocked(send);

beforeEach(() => {
  stubPermissions();
});

describe("App", () => {
  it("routes by phase and follows the background's changes", async () => {
    sendMock.mockResolvedValue(popupState({ phase: "anon" }));
    render(<App />);
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
    sendMock.mockResolvedValue(popupState({ phase: "locked", email: "ann@example.com" }));
    await fakeBrowser.runtime.onMessage.trigger({ type: "changed" }, {}, () => undefined);
    expect(await screen.findByRole("button", { name: "Unlock" })).toBeTruthy();
  });

  it("says so when the background does not answer", async () => {
    sendMock.mockRejectedValue(new Error("no receiver"));
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain("did not answer");
  });

  it("shows the sign-in form again after Start over", async () => {
    const user = userEvent.setup();
    sendMock.mockImplementation((async (req: { type: string }) => {
      if (req.type === "state") return popupState({ phase: "anon", totpRequired: step === "totp" });
      if (req.type === "cancelSignIn") step = "form";
      return undefined;
    }) as never);
    let step = "totp";
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Start over" }));
    await fakeBrowser.runtime.onMessage.trigger({ type: "changed" }, {}, () => undefined);
    expect(await screen.findByLabelText("Master password")).toBeTruthy();
    expect(sendMock).toHaveBeenCalledWith({ type: "cancelSignIn" });
  });

  it("returns to the main view after a lock and unlock", async () => {
    const user = userEvent.setup();
    sendMock.mockResolvedValue(popupState({ phase: "unlocked" }));
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    expect(screen.getByRole("heading", { name: "Settings" })).toBeTruthy();
    sendMock.mockResolvedValue(popupState({ phase: "locked", email: "a@b.c" }));
    await fakeBrowser.runtime.onMessage.trigger({ type: "changed" }, {}, () => undefined);
    await screen.findByRole("button", { name: "Unlock" });
    sendMock.mockResolvedValue(popupState({ phase: "unlocked" }));
    await fakeBrowser.runtime.onMessage.trigger({ type: "changed" }, {}, () => undefined);
    expect(await screen.findByRole("button", { name: "Settings" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull();
  });
});
