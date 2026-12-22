import { beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { teamWorld } from "../test/teams";

beforeEach(() => {
  installFastArgon2();
});

describe("vault settings", () => {
  it("renames a personal vault and shows no member, invite or role controls", async () => {
    const w = await teamWorld();
    const id = await w.session.account!.createVault("Hobby");
    const user = userEvent.setup();
    renderAt(w.session, `/vaults/${id}/settings`);
    expect(await screen.findByRole("heading", { level: 1, name: "Hobby" })).toBeTruthy();
    for (const name of ["Members", "Invites", "Activity"]) {
      expect(screen.queryByRole("region", { name })).toBeNull();
    }
    expect(screen.queryByRole("button", { name: /Leave|Send invite/ })).toBeNull();
    const name = within(screen.getByRole("region", { name: "Vault name" })).getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Garden");
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Garden" })).toBeTruthy();
    expect(w.session.account!.team(id)!.name).toBe("Garden");
    w.session.dispose();
  });

  it("says when the vault's key could not be changed", async () => {
    const w = await teamWorld();
    const id = await w.session.account!.createVault("Hobby");
    renderAt(w.session, `/vaults/${id}/settings`);
    await screen.findByRole("heading", { level: 1, name: "Hobby" });
    expect(screen.queryByText(/key could not be changed/)).toBeNull();
    w.world.team(id).rotationPending = true;
    w.world.failSpaceListPuts = 100;
    await w.session.syncAndWait();
    expect(await screen.findByText(/This vault's key could not be changed/)).toBeTruthy();
    w.session.dispose();
  });

  it("deletes the vault after the master password", async () => {
    const w = await teamWorld();
    const id = await w.session.account!.createVault("Hobby");
    const user = userEvent.setup();
    renderAt(w.session, `/vaults/${id}/settings`);
    const del = within(await screen.findByRole("region", { name: "Delete vault" }));
    await user.type(del.getByLabelText("Master password"), w.server.password);
    await user.click(del.getByRole("button", { name: "Delete vault" }));
    await waitFor(() => expect(w.world.teams.has(id)).toBe(false));
    expect(w.session.account!.teams()).toEqual([]);
    expect(JSON.stringify(w.world.calls)).not.toContain(w.server.password);
    expect(await screen.findByRole("heading", { level: 1, name: "All items" })).toBeTruthy();
    w.session.dispose();
  });

  it("a personal vault typed into the team settings URL goes to its vault settings", async () => {
    const w = await teamWorld();
    const id = await w.session.account!.createVault("Hobby");
    renderAt(w.session, `/teams/${id}/settings`);
    expect(await screen.findByRole("heading", { level: 1, name: "Hobby" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Vault name" })).toBeTruthy();
    for (const name of ["Members", "Invites", "Activity"]) {
      expect(screen.queryByRole("region", { name })).toBeNull();
    }
    w.session.dispose();
  });

  it("is not found for a real team", async () => {
    const w = await teamWorld();
    const id = await w.session.account!.createTeam("Ops");
    renderAt(w.session, `/vaults/${id}/settings`);
    expect(await screen.findByRole("heading", { name: "Vault not found" })).toBeTruthy();
    w.session.dispose();
  });
});
