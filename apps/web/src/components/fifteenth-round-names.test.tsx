import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { newItemPayload } from "@vault/core";
import type { DecryptedFolder, DecryptedItem } from "@vault/vault-client";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { sharedTeam, teamWorld } from "../test/teams";
import { FolderTree, folderOptions } from "./FolderTree";
import { ItemList } from "./ItemList";
import { LinkAccounts } from "./LinkAccounts";

/*
 * Security audit 2026-12-29, fifteenth round, finding 4: with names of 40,000 signs from many scripts, 50 items of a team took
 * the browser half a minute to draw, at each change. So nothing that lists names draws more than 150 signs of one.
 */
const LONG = "a\u0628\u4e00\u0915".repeat(10_000);

const at = { revision: 1, version: "v", updatedAt: "2026-12-29T00:00:00Z", deletedAt: null };
const item = (id: string, name: string): DecryptedItem => ({ id, folderId: null, ...at, payload: newItemPayload({ name, username: LONG, urls: [{ url: `https://${LONG}` }] }) });
const folders: DecryptedFolder[] = [
  { id: "a", name: LONG, parentId: null, ...at },
  { id: "b", name: `b${LONG}`, parentId: "a", ...at },
];

/** The longest text the page draws, or reads out, in one piece: what is in form fields doesn't count, those need all of it. */
function longest(): number {
  const sizes = [0];
  for (const el of document.body.querySelectorAll("*")) {
    for (const a of el.attributes) if (a.name === "title" || a.name.startsWith("aria-")) sizes.push(a.value.length);
    for (const n of el.childNodes) if (n.nodeType === Node.TEXT_NODE) sizes.push(n.nodeValue!.length);
  }
  return Math.max(...sizes);
}

describe("names of items and folders as they are drawn (finding 4)", () => {
  it("in the list of items, its headings and the menu that moves one", () => {
    const actions = { onFavorite: vi.fn(), onTrash: vi.fn(), onMove: vi.fn(), moveTargets: folderOptions(folders) };
    const child = { ...folders[1]!, depth: 1, children: [] };
    render(
      <MemoryRouter>
        <ItemList items={[item("1", LONG), { ...item("2", "Zed"), folderId: "b" }]} unsupported={[]} selectedId={null} actions={actions} tree={{ folderId: null as never, children: [child] }} />
      </MemoryRouter>,
    );
    expect(longest()).toBeLessThan(400);
    const row = screen.getAllByRole("link")[0]!;
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to folder…" }));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").length).toBeGreaterThan(3);
    expect(longest()).toBeLessThan(400);
  });

  it("in the tree of folders and its menus; the rename still starts from all of it", () => {
    render(<FolderTree folders={folders} selected={null} onSelect={vi.fn()} onCreate={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()} onMoveFolders={vi.fn()} />);
    expect(longest()).toBeLessThan(400);
    const menu = () => fireEvent.click(screen.getAllByRole("button", { name: /^Actions for/ })[0]!);
    menu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));
    expect(longest()).toBeLessThan(400);
    fireEvent.click(screen.getByRole("menuitem", { name: "‹ Back" }));
    const asked = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(asked.mock.calls[0]![0]!.length).toBeLessThan(400);
    menu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect(screen.getByLabelText<HTMLInputElement>("Folder name").value).toBe(LONG);
  });

  it("where an imported account is put on an item", () => {
    const own = item("1", `github ${LONG}`);
    render(<LinkAccounts items={[own]} rows={[{ payload: newItemPayload({ name: "github", username: LONG }), choice: { kind: "link", itemId: "1" }, replace: false }]} onChange={vi.fn()} />);
    expect(screen.getByLabelText<HTMLSelectElement>(/^Where to put/).options.length).toBeGreaterThan(2);
    expect(longest()).toBeLessThan(400);
  });

  it("in the trash", async () => {
    installFastArgon2();
    const w = await teamWorld();
    const team = await sharedTeam(w, "Ops");
    const { vault } = w.session.account!.team(team)!;
    const id = await vault.saveItem(null, newItemPayload({ name: LONG.slice(0, 8_000), username: LONG.slice(0, 8_000) }), null);
    await vault.deleteItem(id);
    await w.session.syncAndWait();
    renderAt(w.session, `/vault/trash?space=${team}`);
    await screen.findByRole("button", { name: "Restore" });
    expect(longest()).toBeLessThan(400);
    w.session.dispose();
  });
});
