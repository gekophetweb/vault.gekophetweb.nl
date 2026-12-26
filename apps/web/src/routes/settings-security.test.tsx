import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VaultError } from "@vault/core";
import { HandoverRefusedError, PERSONAL_VAULT_MISSING, type VaultAccount } from "@vault/vault-client";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { sharedTeam, teamWorld } from "../test/teams";

beforeEach(() => {
  installFastArgon2();
});

const COPY =
  "Your teammates will need to check the safety number with you again, once per team. Until they do, you keep access, but can't take part in new team keys.";

/** The account as built with `rotateSignKey` (the world's session is built without it). */
const rotating = (account: VaultAccount, on = true) => Object.defineProperty(account, "rotateSignKey", { value: on });

describe("settings: re-encrypt vault with rotateSignKey", () => {
  it("says teammates check the safety number again, and lists the teams", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops");
    rotating(w.session.account!);
    renderAt(w.session, "/vault/settings");
    const r = within(await screen.findByRole("region", { name: "Re-encrypt vault" }));
    const notice = await r.findByText(COPY);
    expect(within(notice.parentElement!).getByText("Ops")).toBeTruthy();
    w.session.dispose();
  });

  it("shows none of it with the flag off", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops");
    renderAt(w.session, "/vault/settings");
    await screen.findByRole("region", { name: "Re-encrypt vault" });
    expect(screen.queryByText(COPY)).toBeNull();
    w.session.dispose();
  });

  it("a refused hand-over shows its message on the screen", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops", "admin");
    rotating(w.session.account!);
    const refused = new HandoverRefusedError(teamId, "Ops");
    vi.spyOn(w.session, "rotateAccountKey").mockRejectedValue(refused);
    const user = userEvent.setup();
    renderAt(w.session, "/vault/settings");
    const r = within(await screen.findByRole("region", { name: "Re-encrypt vault" }));
    await user.type(r.getByLabelText("Master password"), w.server.password);
    await user.click(r.getByRole("button", { name: "Re-encrypt vault" }));
    expect((await r.findByRole("alert")).textContent).toBe(refused.message);
    expect(refused.message).toContain('"Ops"');
    w.session.dispose();
  });

  it("a personal vault the server doesn't list stops it, until the user says it was deleted", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    vi.spyOn(w.session, "rotateAccountKey").mockRejectedValue(new VaultError(PERSONAL_VAULT_MISSING, "Not listed."));
    let missing = ["v1", "v2"];
    vi.spyOn(account, "missingVaults").mockImplementation(() => missing);
    const forget = vi.spyOn(account, "forgetMissingVaults").mockImplementation(async () => {
      missing = [];
    });
    vi.spyOn(account, "missingVaultName").mockImplementation((id) => (id === "v1" ? "Holiday" : null));
    const ask = vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(w.session, "/vault/settings");
    const r = within(await screen.findByRole("region", { name: "Re-encrypt vault" }));
    expect(r.queryByRole("button", { name: "I deleted them" })).toBeNull();
    await user.type(r.getByLabelText("Master password"), w.server.password);
    await user.click(r.getByRole("button", { name: "Re-encrypt vault" }));
    expect((await r.findByRole("alert")).textContent).toBe("Not listed.");
    expect(forget).not.toHaveBeenCalled();
    expect(r.getByText("Holiday")).toBeTruthy();
    expect(r.getByText("A vault whose name this device doesn't have")).toBeTruthy();
    // Hidden after the screen was drawn: never part of what the user confirms.
    missing = ["v1", "v2", "v3"];
    await user.click(r.getByRole("button", { name: "I deleted them" }));
    expect(ask.mock.calls[0]![0]).toContain("Holiday");
    expect(forget.mock.calls).toEqual([[["v1", "v2"]]]);
    await waitFor(() => expect(r.queryByRole("button", { name: "I deleted them" })).toBeNull());
    w.session.dispose();
  });
});

describe("settings: a signing key that isn't the user's", () => {
  it("says so on Security and Teams, and is replaced with the master password", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    let foreign = true;
    vi.spyOn(account, "signKeyNotOurs").mockImplementation(() => foreign);
    const replace = vi.spyOn(w.session, "replaceSignKey").mockImplementation(async (_auth, accountKey) => {
      expect(accountKey.some((b) => b !== 0)).toBe(true); // not wiped before it is used
      foreign = false;
    });
    const user = userEvent.setup();
    const teams = renderAt(w.session, "/teams");
    const warning = await screen.findByText(/signing key on your account isn't yours/);
    expect(within(warning).getByRole("link", { name: "Settings" }).getAttribute("href")).toBe("/vault/settings");
    teams.unmount();
    renderAt(w.session, "/vault/settings");
    const r = within(await screen.findByRole("region", { name: "Security" }));
    expect(r.getByRole("alert").textContent).toContain("isn't yours");
    expect(r.getByRole("alert").textContent).toContain("Don't save anything in a team");
    expect(r.getByRole("alert").textContent).not.toContain("Your items are safe");
    await user.type(r.getByLabelText("Master password"), w.server.password);
    await user.click(r.getByRole("button", { name: "Replace signing key" }));
    expect((await r.findByRole("status")).textContent).toContain("was replaced");
    expect(replace).toHaveBeenCalledOnce();
    expect(replace.mock.calls[0]![1].every((b) => b === 0)).toBe(true);
    w.session.dispose();
  });

  it("shows nothing of it otherwise", async () => {
    const w = await teamWorld();
    renderAt(w.session, "/vault/settings");
    const r = within(await screen.findByRole("region", { name: "Security" }));
    expect(r.queryByRole("button", { name: "Replace signing key" })).toBeNull();
    w.session.dispose();
  });
});
