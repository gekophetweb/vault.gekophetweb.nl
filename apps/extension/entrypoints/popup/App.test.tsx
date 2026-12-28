import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { send } from "../../src/messages";
import { App } from "./App";
import { answerRows, itemRow, popupState, stubPermissions, stubTab } from "./screens/test-helpers";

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

  // The browser reads the popup's files from disk each time, but runs the background and the manifest it loaded earlier.
  it("offers a restart when the browser still runs an older version, whose answers it can't read", async () => {
    const user = userEvent.setup();
    const loaded = vi.fn(() => ({ version: "0.1.28" }));
    const reload = vi.fn();
    Object.assign(fakeBrowser.runtime, { getManifest: loaded, reload });
    // What 0.1.28 answers: no `warnings`, which left the popup blank.
    const { warnings: _, ...status } = popupState().status;
    sendMock.mockImplementation((async (req: { type: string }) => (req.type === "state" ? { ...popupState({ phase: "unlocked" }), status } : undefined)) as never);
    render(<App version="0.1.42" />);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Vault was updated");
    expect(screen.getByText(/0\.1\.42/)).toBeTruthy();
    expect(sendMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Restart Vault" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  // The manifest can be new while the browser still runs the old service worker: only its own answer tells.
  it.each([
    ["it says no version", {}],
    ["it says another version", { version: "0.1.44" }],
  ])("offers a restart when the manifest is current but the background is older: %s", async (_name, running) => {
    Object.assign(fakeBrowser.runtime, { getManifest: () => ({ version: "0.1.45" }) });
    const { version: _v, ...state } = popupState({ phase: "unlocked" });
    const { warnings: _w, ...status } = state.status;
    sendMock.mockImplementation((async (req: { type: string }) => (req.type === "state" ? { ...state, status, ...running } : undefined)) as never);
    render(<App version="0.1.45" />);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Vault was updated");
    expect(screen.getByRole("button", { name: "Restart Vault" })).toBeTruthy();
  });

  it("opens as usual when the browser runs this version", async () => {
    Object.assign(fakeBrowser.runtime, { getManifest: () => ({ version: "0.1.42" }) });
    sendMock.mockResolvedValue(popupState({ phase: "anon", version: "0.1.42" }));
    render(<App version="0.1.42" />);
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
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

  it("switches vault and shows that vault's items without any broadcast from the background", async () => {
    const user = userEvent.setup();
    stubTab("https://example.com");
    let choice = "all";
    const vaults = [
      { id: "personal", name: "My vault", kind: "main" as const },
      { id: "t1", name: "Team Blue", kind: "team" as const },
    ];
    const mine = itemRow("m", { payload: { name: "Mine" } });
    const team = itemRow("t", { vault: "t1", vaultName: "Team Blue", payload: { name: "Team thing" } });
    sendMock.mockImplementation((async (req: { type: string; choice?: string }) => {
      if (req.type === "state") return popupState({ phase: "unlocked", vaults, vaultChoice: choice });
      if (req.type === "setVaultChoice") choice = req.choice!;
      if (req.type === "items") return answerRows({ suggested: [], items: choice === "t1" ? [team] : [mine, team] }, req);
      if (req.type === "folders") return [];
      return undefined;
    }) as never);
    render(<App />);
    expect(await screen.findByText("Mine")).toBeTruthy();
    await user.selectOptions(screen.getByRole("combobox", { name: "Vault" }), "t1");
    // No onMessage.trigger here: the popup must refresh on its own.
    await waitFor(() => expect(screen.queryByText("Mine")).toBeNull());
    expect(screen.getByText("Team thing")).toBeTruthy();
    expect((screen.getByRole("combobox", { name: "Vault" }) as HTMLSelectElement).value).toBe("t1");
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
