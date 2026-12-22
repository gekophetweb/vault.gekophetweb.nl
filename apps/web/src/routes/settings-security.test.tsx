import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HandoverRefusedError, type VaultAccount } from "@vault/vault-client";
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
});
