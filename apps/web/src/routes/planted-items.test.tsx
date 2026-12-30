import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { newItemPayload, type ItemPayload } from "@vault/core";
import { TEAM_KEY_UNTRUSTED, type SyncError, type VaultAccount } from "@vault/vault-client";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { sharedTeam, teamWorld } from "../test/teams";

// What a member of one team, or the server, can put in front of the user (security review 2026-12-23).
beforeEach(() => {
  installFastArgon2();
});

const login = (username: string, password = "real") => newItemPayload({ name: "Bank", username, password });

/** Teams Alpha and Beta; Beta's "real-user" item, and one with the same id that a member planted in Alpha. */
async function planted() {
  const w = await teamWorld();
  const alpha = await sharedTeam(w, "Alpha");
  const beta = await sharedTeam(w, "Beta");
  const id = await w.b.team(beta)!.vault.saveItem(null, login("real-user"), null);
  await w.b.sync();
  type Encrypts = { key: { encryptItem(id: string, p: ItemPayload): Promise<object> } };
  const enc = await (w.b.team(alpha)!.vault as unknown as Encrypts).key.encryptItem(id, login("planted-user"));
  w.world.team(alpha).space.seedItem({ id, folderId: null, deletedAt: null, ...enc } as never);
  await w.session.syncAndWait();
  const passwords = async () => {
    await w.session.syncAndWait();
    await w.b.sync();
    const of = (t: string) => w.b.team(t)!.vault.items().find((i) => i.id === id);
    return { alpha: of(alpha)?.payload.password, beta: of(beta)?.payload.password };
  };
  return { w, alpha, beta, id, passwords };
}

async function saveNewPassword() {
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "NEW-SECRET" } });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" });
  await userEvent.click(save);
  await waitFor(() => expect(save.disabled).toBe(true));
}

describe("two teams with an item of the same id", () => {
  it("a team's list opens and saves that team's item", async () => {
    const { w, beta, passwords } = await planted();
    renderAt(w.session, `/vault?space=${beta}`);
    await userEvent.click(await screen.findByText("real-user"));
    expect(screen.getByLabelText<HTMLInputElement>("Username").value).toBe("real-user");
    await saveNewPassword();
    expect(await passwords()).toEqual({ alpha: "real", beta: "NEW-SECRET" });
    w.session.dispose();
  });

  it("under All items each row is its own item: its team, what it opens, and what its menu does", async () => {
    const { w, beta, id, passwords } = await planted();
    renderAt(w.session, "/vault?space=all");
    const row = (await screen.findByText("real-user")).closest("a")!;
    expect(within(row).getByText(/^Team: \(since .*\) Beta$/)).toBeTruthy();
    expect(within(screen.getByText("planted-user").closest("a")!).getByText(/^Team: \(since .*\) Alpha$/)).toBeTruthy();
    await userEvent.click(row);
    expect(screen.getByLabelText<HTMLInputElement>("Username").value).toBe("real-user");
    expect(document.querySelectorAll(".item-list li.selected")).toHaveLength(1);
    await saveNewPassword();
    expect(await passwords()).toEqual({ alpha: "real", beta: "NEW-SECRET" });

    fireEvent.contextMenu(screen.getByText("real-user"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    await waitFor(() => expect(w.session.account!.team(beta)!.vault.items().find((i) => i.id === id)!.deletedAt).not.toBeNull());
    expect(screen.getByText("planted-user")).toBeTruthy();
    w.session.dispose();
  });
});

describe("an item that goes while it is open", () => {
  it.each(["its own link", "All items", "All items without a team in the link"])("isn't replaced by another team's with the same id (%s)", async (how) => {
    const { w, alpha, beta, id } = await planted();
    // Without a team in the link the first one with the item opens: the planted one goes, and Beta's must not take over.
    const goes = how.endsWith("in the link") ? alpha : beta;
    const search = how === "its own link" ? `?space=${beta}` : how === "All items" ? `?space=all&in=${beta}` : "?space=all";
    renderAt(w.session, `/vault/item/${id}${search}`);
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "NEW-SECRET" } });
    const space = w.world.team(goes).space;
    space.itemRows.delete(id);
    space.purgedRevision = ++space.revision;
    await act(() => w.session.syncAndWait());
    expect(await screen.findByText("Item not found")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    w.session.dispose();
  });
});

describe("Open website", () => {
  const url = (u: string) => ({ url: u, match: "host" as const });
  it("only opens the address the row shows", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const w = await teamWorld();
    const t = await sharedTeam(w, "Alpha");
    const save = (name: string, urls: string[]) => w.b.team(t)!.vault.saveItem(null, newItemPayload({ name, urls: urls.map(url) }), null);
    await save("Odd", ["https://x@bank.example", "https://evil.example/login"]);
    await save("Fine", ["https://shop.example/a", "https://evil.example/login"]);
    await w.b.sync();
    await w.session.syncAndWait();
    renderAt(w.session, `/vault?space=${t}`);
    fireEvent.contextMenu(await screen.findByText("Odd"));
    await screen.findByRole("menuitem", { name: "Open" });
    expect(screen.queryByRole("menuitem", { name: /^Open ./ })).toBeNull();
    await userEvent.keyboard("{Escape}");
    fireEvent.contextMenu(screen.getByText("Fine"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Open shop.example" }));
    expect(open.mock.calls.map((c) => c[0])).toEqual(["https://shop.example/a"]);
    open.mockRestore();
    w.session.dispose();
  });
});

describe("a warning about a team's key or the account's teams", () => {
  const MSG = "Don't save anything here for now.";
  async function warned() {
    const w = await teamWorld();
    const t = await sharedTeam(w, "Alpha");
    const account = w.session.account!;
    const id = await account.personal.saveItem(null, login("me"), null);
    await w.session.syncAndWait();
    (account as unknown as { spaces: Map<string, { ownEntryError: SyncError | null }> }).spaces.get(t)!.ownEntryError = { code: TEAM_KEY_UNTRUSTED, message: MSG, at: "" };
    (account as unknown as { view: null }).view = null;
    return { w, t, id, account };
  }

  it("shows where an item is moved to that team", async () => {
    const { w, id } = await warned();
    renderAt(w.session, `/vault/item/${id}`);
    await userEvent.click(await screen.findByRole("button", { name: /^Move to (a )?(vault|team)/ }));
    const form = (await screen.findByRole("heading", { name: /^Move to a/ })).closest("form")!;
    expect(within(form).getByText(new RegExp(MSG))).toBeTruthy();
    w.session.dispose();
  });

  it("shows where a file is imported into that team", async () => {
    const { w, t } = await warned();
    renderAt(w.session, `/vault/import?space=${t}`);
    const field = (await screen.findByLabelText("Import into")).closest(".field") as HTMLElement;
    expect(within(field).getByText(new RegExp(MSG))).toBeTruthy();
    w.session.dispose();
  });

  it("a refused team list is said on the page, whatever else the sync says", async () => {
    const w = await teamWorld();
    const spy = vi.spyOn(w.session.account as VaultAccount, "spaceListError").mockReturnValue({ code: "space_list_missing", message: MSG, at: "" });
    renderAt(w.session, "/vault");
    expect((await screen.findAllByRole("alert")).some((a) => a.textContent!.includes(MSG))).toBe(true);
    spy.mockRestore();
    w.session.dispose();
  });
});

describe("an item a member marked as a conflict copy of something that is no item (security review 2026-12-24, sixth round)", () => {
  it.each(["?", "#", "../../\t/evil.example"])("%j doesn't stop the team's list or All items", async (value) => {
    const w = await teamWorld();
    const alpha = await sharedTeam(w, "Alpha");
    const vault = w.b.team(alpha)!.vault;
    await vault.saveItem(null, newItemPayload({ name: "Honest" }), null);
    await vault.saveItem(null, newItemPayload({ name: "Planted", fields: [{ name: "vault:conflictOf", value, hidden: false }] }), null);
    await w.b.sync();
    await w.session.syncAndWait();
    for (const space of [alpha, "all"]) {
      const page = renderAt(w.session, `/vault?space=${space}`);
      expect(await screen.findByText("Honest")).toBeTruthy();
      expect(screen.getByText("Planted")).toBeTruthy();
      page.unmount();
    }
    w.session.dispose();
  });

  it("shows such a field in the form, so what fills the item can be removed (security review 2026-12-25, eighth round)", async () => {
    const w = await teamWorld();
    const alpha = await sharedTeam(w, "Alpha");
    const id = await w.b.team(alpha)!.vault.saveItem(null, newItemPayload({ name: "Planted", fields: [{ name: "vault:conflictOf", value: "A".repeat(1000), hidden: false }] }), null);
    await w.b.sync();
    await w.session.syncAndWait();
    renderAt(w.session, `/vault/item/${id}?space=${alpha}`);
    expect(await screen.findByDisplayValue("vault:conflictOf")).toBeTruthy();
    expect(screen.getByDisplayValue("A".repeat(1000))).toBeTruthy();
    w.session.dispose();
  });
});
