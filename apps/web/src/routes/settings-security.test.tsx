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
