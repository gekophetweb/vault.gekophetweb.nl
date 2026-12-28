import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { newItemPayload } from "@vault/core";
import { ApiError } from "@vault/api-client";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { sharedTeam, teamWorld } from "../test/teams";

// Warnings the web app didn't show, or not where it matters: security audit 2026-12-26 (eleventh round), findings 6 and 7, and
// 2026-12-27 (twelfth round), findings 7 and 15.
beforeEach(() => {
  installFastArgon2();
});

/** A team whose change to "Shared" the server refuses. */
async function refusedInTeam() {
  const w = await teamWorld();
  const id = await sharedTeam(w, "Ops");
  const vault = w.session.account!.team(id)!.vault;
  const api = (vault as unknown as { api: { putItem: unknown } }).api;
  const real = api.putItem;
  const refuse = (error: unknown) => (api.putItem = async () => Promise.reject(error));
  return { w, id, vault, refuse, restore: () => (api.putItem = real) };
}

describe("the pill at the top is about every vault (11th round, finding 7)", () => {
  it.each(["/vault", "/vault?space=all"])("a change a team refused isn't 'Synced' on %s, and is listed with the team's name", async (at) => {
    const { w, vault, refuse, restore } = await refusedInTeam();
    refuse(new ApiError("validation", "Storage is full", 400, {}, true));
    const item = await vault.saveItem(null, newItemPayload({ name: "Shared", password: "x" }), null);
    await w.session.syncAndWait();
    restore();
    renderAt(w.session, at);
    expect(screen.queryByText("Synced")).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "1 change rejected" }));
    const panel = within(await screen.findByRole("dialog", { name: "Changes the server refused" }));
    expect(panel.getByText("Shared")).toBeTruthy();
    expect(panel.getByText(/Team: Ops/)).toBeTruthy();
    await userEvent.click(panel.getByRole("button", { name: "Save again" }));
    await act(() => w.session.syncAndWait());
    await waitFor(() => expect(screen.getByText("Synced")).toBeTruthy());
    expect(vault.items().map((i) => i.id)).toEqual([item]);
    w.session.dispose();
  });

  it("a change that can't be sent to a team counts, and the team is named", async () => {
    const { w, vault, refuse } = await refusedInTeam();
    refuse(new ApiError("internal", "Server error", 500, {}, true));
    await vault.saveItem(null, newItemPayload({ name: "Shared" }), null);
    await w.session.syncAndWait();
    renderAt(w.session, "/vault");
    const pill = await screen.findByText(/Sync problem/);
    expect(pill.getAttribute("title")).toMatch(/^Team: Ops: /);
    expect(screen.queryByText("Synced")).toBeNull();
    w.session.dispose();
  });
});

describe("warnings on the vault page", () => {
  it("says that the signing key isn't the user's (11th round, finding 6)", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "signKeyNotOurs").mockReturnValue(true);
    renderAt(w.session, "/vault");
    const warning = (await screen.findAllByText(/signing key on your account isn't yours/))[0]!;
    expect(within(warning).getByRole("link", { name: "Settings" }).getAttribute("href")).toBe("/vault/settings");
    w.session.dispose();
  });

  it("says that someone who was removed is a member again, next to the team's other error (12th round, finding 15)", async () => {
    const w = await teamWorld();
    const id = await sharedTeam(w, "Ops", "admin");
    const account = w.session.account!;
    const real = account.teams.bind(account);
    const views = real().map((t) => ({ ...t, removedBack: ["b"], lastError: { code: "conflict", message: "Something else", at: "2026-12-27T00:00:00.000Z" } }));
    vi.spyOn(account, "teams").mockImplementation(() => views);
    renderAt(w.session, `/vault?space=${id}`);
    expect((await screen.findAllByText(/Someone you removed from this team is a member now/)).length).toBeGreaterThan(0);
    w.session.dispose();
  });
});

describe("a team that is closed here because of the user's own keys (11th round, finding 10)", () => {
  it("is said on the vault page and on the Teams page", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.account!, "closedWarnings").mockReturnValue([{ id: "t9", message: "This team's member list has a key for you that isn't yours." }]);
    for (const at of ["/vault", "/teams"]) {
      const { unmount } = renderAt(w.session, at);
      const said = (await screen.findAllByText(/has a key for you that isn't yours/))[0]!;
      expect(said.textContent).toMatch(/^A team that isn't shown here:/);
      unmount();
    }
    w.session.dispose();
  });
});

describe("a master password for each server (12th round, finding 19)", () => {
  it("is asked for where a new one is chosen", async () => {
    const w = await teamWorld();
    const { unmount } = renderAt(w.session, "/vault/settings");
    expect(within(await screen.findByRole("region", { name: "Master password" })).getByText(/don't use for another Vault server or region/)).toBeTruthy();
    unmount();
    w.session.dispose();
  });
});

describe("deleting what can't be opened (12th round, finding 7)", () => {
  it("the trash page says another device may have the good copies, and to sync it first", async () => {
    const w = await teamWorld();
    vi.spyOn(w.session.vault!, "undecryptable").mockReturnValue({ itemIds: ["x", "y"], folderIds: [] });
    renderAt(w.session, "/vault/trash");
    const hint = await screen.findByText(/Your key doesn't open them/);
    expect(hint.textContent).toMatch(/your own items/);
    expect(hint.textContent).toMatch(/open Vault on your other devices first.*sync/i);
    w.session.dispose();
  });
});
