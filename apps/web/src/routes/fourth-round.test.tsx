import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { newItemPayload } from "@vault/core";
import { USER_ID, installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { sharedTeam, teamItem, teamWorld, type TeamWorld } from "../test/teams";

// Security review 2026-12-23, fourth round (M4, L7, L8).
beforeEach(() => {
  installFastArgon2();
  localStorage.clear();
});

const csv = () => new File(["name,url,username,password\nRouter,https://r.example,root,s3cret\n"], "x.csv", { type: "text/csv" });
const names = (w: TeamWorld) => w.session.account!.personal.items().map((i) => i.payload.name);
const vaultField = async () => (await screen.findByText("Vault", { selector: ".editor .label" })).closest(".field")!;
const HINT = "Everyone in this team can see it.";

/** The teams of the open account, hidden and shown again as when a device stops and starts trusting one. */
function hideTeams(w: TeamWorld) {
  const account = w.session.account!;
  const real = { teams: account.teams.bind(account), realTeams: account.realTeams.bind(account) };
  let hidden = false;
  vi.spyOn(account, "teams").mockImplementation(() => (hidden ? [] : real.teams()));
  vi.spyOn(account, "realTeams").mockImplementation(() => (hidden ? [] : real.realTeams()));
  return (h: boolean) =>
    act(async () => {
      hidden = h;
      (account as unknown as { emit(): void }).emit();
    });
}

describe("a team named My vault (M4)", () => {
  it("is marked as a team in the list, the switcher and the item", async () => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "My vault");
    const id = await teamItem(w, team, "Bank");
    await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Bank" }), null);
    const list = renderAt(w.session, "/vault?space=all");
    const badges = await waitFor(() => {
      const b = [...document.querySelectorAll(".badge-space")].map((e) => e.textContent).sort();
      expect(b).toHaveLength(2);
      return b;
    });
    expect(badges).toEqual(["My vault", "Team: My vault"]);
    expect(screen.getByRole("option", { name: "Team: My vault" })).toBeTruthy();
    list.unmount();
    renderAt(w.session, `/vault/item/${id}?space=${team}`);
    expect((await vaultField()).textContent).toContain("Team: My vault");
    expect(screen.getByText(HINT)).toBeTruthy();
    w.session.dispose();
  });

  it("an item of one's own says so, without the team hint", async () => {
    const w = await teamWorld();
    renderAt(w.session, "/vault/new");
    expect((await vaultField()).textContent).toBe("VaultMy vault");
    expect(screen.queryByText(HINT)).toBeNull();
    w.session.dispose();
  });
});

describe("signing out with a team closed here (L7)", () => {
  it("counts its unsynced changes and asks", async () => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Ops");
    const vault = w.session.account!.team(team)!.vault;
    await vault.saveItem(null, newItemPayload({ name: "New root password" }), null);
    await vault.idle();
    await hideTeams(w)(true);
    expect(await w.session.pendingCount()).toBe(1);
    const confirm = vi.fn(() => false);
    expect(await w.session.logout(confirm)).toBe(false);
    expect(confirm).toHaveBeenCalledWith(1);
    w.session.dispose();
  });
});

describe("the chosen vault stays the chosen one (L8)", () => {
  async function choose(user: ReturnType<typeof userEvent.setup>) {
    await user.selectOptions(await screen.findByLabelText("Format"), "browser-csv");
    await user.upload(screen.getByLabelText("File"), csv());
  }

  it("import: a team that goes during the preview stops it, nothing goes to My vault", async () => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Ops");
    renderAt(w.session, `/vault/import?space=${team}`);
    const user = userEvent.setup();
    await choose(user);
    expect(await screen.findByRole("button", { name: "Import into Team: Ops" })).toBeTruthy();
    await w.b.remove(team, USER_ID);
    await act(() => w.session.syncAndWait());
    expect((await screen.findByRole("alert")).textContent).toContain("Team: Ops");
    expect(screen.queryByRole("button", { name: /^Import into/ })).toBeNull();
    expect(names(w)).toEqual([]);
    w.session.dispose();
  });

  it("import: a team that comes back doesn't take an import meant for My vault", async () => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Ops");
    const hide = hideTeams(w);
    renderAt(w.session, `/vault/import?space=${team}`);
    const user = userEvent.setup();
    await screen.findByLabelText("Import into");
    await hide(true);
    expect((await screen.findByRole("alert")).textContent).toContain("Team: Ops");
    await hide(false);
    expect(screen.getByLabelText<HTMLSelectElement>("Import into").value).toBe("personal");
    await choose(user);
    await user.click(await screen.findByRole("button", { name: "Import into My vault" }));
    expect((await screen.findByText(/^Imported 1 item/)).textContent).toContain("My vault");
    expect(names(w)).toEqual(["Router"]);
    expect(w.session.account!.team(team)!.vault.items()).toEqual([]);
    w.session.dispose();
  });

  it("new item: a draft for a team isn't saved to My vault once the team is gone", async () => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Ops");
    const hide = hideTeams(w);
    renderAt(w.session, `/vault/new?space=${team}`);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Name"), "Router");
    await hide(true);
    expect(screen.queryByRole("button", { name: "Save item" })).toBeNull();
    expect(screen.getByText(/isn't available on this device any more/)).toBeTruthy();
    // Back again: the draft is still there, and still the team's.
    await hide(false);
    expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("Router");
    await user.click(screen.getByRole("button", { name: "Save item" }));
    await waitFor(() => expect(w.session.account!.team(team)!.vault.items().map((i) => i.payload.name)).toEqual(["Router"]));
    expect(names(w)).toEqual([]);
    w.session.dispose();
  });

  it("new item: a draft for My vault doesn't move to a team that comes back", async () => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Ops");
    const hide = hideTeams(w);
    await hide(true);
    renderAt(w.session, `/vault/new?space=${team}`);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Name"), "Private");
    await hide(false);
    await user.click(screen.getByRole("button", { name: "Save item" }));
    await waitFor(() => expect(names(w)).toEqual(["Private"]));
    expect(w.session.account!.team(team)!.vault.items()).toEqual([]);
    w.session.dispose();
  });
});

describe("review of the fourth round", () => {
  it("export says which one is a team", async () => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "My vault", "admin");
    renderAt(w.session, `/vault/export?space=${team}`);
    await userEvent.setup().click(await screen.findByRole("radio", { name: "Export this team" }));
    expect(screen.getByRole("button", { name: "Download encrypted export of Team: My vault" })).toBeTruthy();
    expect(screen.getByText(/^Every item and folder of Team: My vault\./)).toBeTruthy();
    w.session.dispose();
  });

  it("a new item from a link to a team that is gone opens in My vault once saved", async () => {
    const w = await teamWorld();
    renderAt(w.session, "/vault/new?space=0190a000-0000-7000-8000-00000000dead");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Name"), "Private");
    await user.click(screen.getByRole("button", { name: "Save item" }));
    expect(await screen.findByRole("heading", { name: "Private" })).toBeTruthy();
    expect(screen.queryByText("Item not found")).toBeNull();
    w.session.dispose();
  });
});

it("leaving the sign-in page ends the sign-in under way (L9)", async () => {
  const w = await teamWorld();
  await w.session.logout(() => true);
  const cancel = vi.spyOn(w.session, "cancelLogin");
  const page = renderAt(w.session, "/login");
  await screen.findByLabelText("Email");
  cancel.mockClear();
  page.unmount();
  expect(cancel).toHaveBeenCalled();
  w.session.dispose();
});
