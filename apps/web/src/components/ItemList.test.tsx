import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { newItemPayload } from "@vault/core";
import type { DecryptedItem } from "@vault/vault-client";
import { ItemList, listRows, sortItems, webHref, type ItemActions } from "./ItemList";
import type { FolderNode } from "./FolderTree";

const ORIG = "0190a000-0000-7000-8000-00000000000a";
const COPY = "0190a000-0000-7000-8000-00000000000b";
const LOCAL = "0190a000-0000-7000-8000-00000000000c";

function item(id: string, name: string, extra: Partial<DecryptedItem> = {}, favorite = false): DecryptedItem {
  return {
    id,
    folderId: null,
    revision: 1,
    version: id,
    updatedAt: "2026-11-27T10:00:00Z",
    deletedAt: null,
    payload: newItemPayload({ name, username: "me", favorite }),
    ...extra,
  };
}

const folder = (id: string, name: string, depth: number, children: FolderNode[] = []): FolderNode =>
  ({
    id,
    name,
    parentId: null,
    revision: 1,
    version: id,
    updatedAt: "2026-11-27T10:00:00Z",
    deletedAt: null,
    depth,
    children,
  }) as FolderNode;

const renderList = (items: DecryptedItem[], unsupported = [] as { id: string; reason: string }[]) =>
  render(
    <MemoryRouter>
      <ItemList items={items} unsupported={unsupported.map((u) => ({ deletedAt: null, space: "personal", ...u }))} selectedId={null} />
    </MemoryRouter>,
  );

describe("ItemList", () => {
  it("marks a conflict copy with a badge linking to the original", () => {
    renderList([item(ORIG, "Mail"), item(COPY, "Mail (conflict)", { conflictOf: ORIG })]);
    const row = screen.getByText("Mail (conflict)").closest("li")!;
    const badge = within(row).getByRole("link", { name: /^conflict$/i });
    expect(badge.getAttribute("href")).toBe(`/vault/item/${ORIG}`);
    const plain = screen.getByText("Mail").closest("li")!;
    expect(within(plain).queryByText(/conflict/i)).toBeNull();
  });

  it("marks rejected (local only) rows as not synced", () => {
    renderList([item(LOCAL, "Bank", { localOnly: true })]);
    expect(screen.getByText("Not synced")).toBeTruthy();
  });

  it("lists unsupported items read-only with an update hint", () => {
    renderList([], [{ id: ORIG, reason: "unsupported_payload" }]);
    expect(screen.getByText(/created by a newer version/i)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /created by a newer version/i })).toBeNull();
  });

  it("lists a folder as a tree: own items, then each subfolder with its items, empty ones left out", () => {
    // Children come sorted by name, as buildTree makes them.
    const tree = {
      folderId: "work",
      children: [
        folder("a", "Admin", 1, [folder("empty", "Empty", 2)]),
        folder("b", "Banking", 1, [folder("deep", "Deep", 2)]),
      ],
    };
    const rows = listRows(
      [
        item("1", "Zed", { folderId: "work" }),
        item("2", "Bank", { folderId: "b" }),
        item("3", "Vault", { folderId: "deep" }),
        item("4", "Portal", { folderId: "a" }),
      ],
      tree,
    );
    expect(rows.map((r) => (r.kind === "item" ? `${r.depth}:${r.item.payload.name}` : `${r.depth}:[${r.folder.name} ${r.count}]`))).toEqual([
      "0:Zed",
      "0:[Admin 1]",
      "1:Portal",
      "0:[Banking 2]",
      "1:Bank",
      "1:[Deep 1]",
      "2:Vault",
    ]);
  });

  it("hides a collapsed subfolder's items and subfolders but keeps its heading and count", () => {
    const tree = { folderId: "work", children: [folder("b", "Banking", 1, [folder("deep", "Deep", 2)])] };
    const items = [item("1", "Zed", { folderId: "work" }), item("2", "Bank", { folderId: "b" }), item("3", "Vault", { folderId: "deep" })];
    const label = (r: ReturnType<typeof listRows>[number]) =>
      r.kind === "item" ? r.item.payload.name : `[${r.folder.name} ${r.count}${r.collapsed ? " shut" : ""}]`;
    expect(listRows(items, tree, new Set(["b"])).map(label)).toEqual(["Zed", "[Banking 2 shut]"]);
    expect(listRows(items, tree, new Set(["deep"])).map(label)).toEqual(["Zed", "[Banking 2]", "Bank", "[Deep 1 shut]"]);
  });

  it("collapses and opens a subfolder when its heading is clicked, staying in the folder", () => {
    const tree = { folderId: "work", children: [folder("b", "Banking", 1)] };
    render(
      <MemoryRouter>
        <ItemList items={[item("1", "Zed", { folderId: "work" }), item("2", "Bank", { folderId: "b" })]} unsupported={[]} selectedId={null} tree={tree} />
      </MemoryRouter>,
    );
    const head = screen.getByRole("button", { name: /banking/i });
    expect(head.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Bank")).toBeNull();
    expect(screen.getByText("Zed")).toBeTruthy();
    fireEvent.click(head);
    expect(screen.getByText("Bank")).toBeTruthy();
  });

  it("puts favourites first, then sorts by name", () => {
    const sorted = sortItems([item("1", "b"), item("2", "a"), item("3", "z", {}, true)]);
    expect(sorted.map((i) => i.payload.name)).toEqual(["z", "a", "b"]);
  });

  it("picks rows with Shift/Ctrl-click instead of opening them in a new tab", () => {
    render(
      <MemoryRouter initialEntries={["/vault"]}>
        <Routes>
          <Route path="/vault" element={<ItemList items={[item("1", "a"), item("2", "b"), item("3", "c")]} unsupported={[]} selectedId={null} draggable />} />
          <Route path="/vault/item/:id" element={<p>opened</p>} />
        </Routes>
      </MemoryRouter>,
    );
    const row = (name: string) => screen.getByText(name).closest("a")!;
    expect(fireEvent.click(row("a"), { ctrlKey: true })).toBe(false); // default prevented: no new tab
    fireEvent.click(row("c"), { shiftKey: true });
    expect(screen.getByRole("status").textContent).toMatch(/3 selected/);
    fireEvent.click(row("b"), { ctrlKey: true });
    expect(screen.getByRole("status").textContent).toMatch(/2 selected/);
    expect(screen.queryByText("opened")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(row("b"));
    expect(screen.getByText("opened")).toBeTruthy();
  });
});

describe("ItemList selection and context menu", () => {
  const three = () => [item("1", "a"), item("2", "b", {}, true), item("3", "c")];
  const actions = () => ({
    onFavorite: vi.fn<ItemActions["onFavorite"]>(),
    onTrash: vi.fn<ItemActions["onTrash"]>(),
    onMove: vi.fn<NonNullable<ItemActions["onMove"]>>(),
    moveTargets: [
      { id: "f1", label: "Work" },
      { id: "f2", label: "  Sub" },
    ],
  });
  const renderWith = (items: DecryptedItem[], a?: ItemActions) =>
    render(
      <MemoryRouter initialEntries={["/vault"]}>
        <Routes>
          <Route path="/vault" element={<ItemList items={items} unsupported={[]} selectedId={null} actions={a} />} />
          <Route path="/vault/item/:id" element={<p>opened</p>} />
        </Routes>
      </MemoryRouter>,
    );
  const row = (name: string) => screen.getByText(name).closest("a")!;
  const box = (name: string) => screen.getByRole("checkbox", { name: `Select ${name}` }) as HTMLInputElement;

  it("ticks rows with checkboxes, Shift-ticks a range, and selects all", () => {
    renderWith(three());
    fireEvent.click(box("b"));
    expect(screen.getByRole("status").textContent).toMatch(/1 selected/);
    fireEvent.click(box("c"), { shiftKey: true });
    // Sorted: b (favourite), a, c. From b to c is all three.
    expect(screen.getByRole("status").textContent).toMatch(/3 selected/);
    fireEvent.click(box("a"));
    expect(box("a").checked).toBe(false);
    expect(screen.queryByText("opened")).toBeNull();

    const all = screen.getByRole("checkbox", { name: /select all/i }) as HTMLInputElement;
    expect(all.indeterminate).toBe(true);
    fireEvent.click(all);
    expect(screen.getByRole("status").textContent).toMatch(/3 selected/);
    fireEvent.click(all);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("replaces the browser menu on a row with the item's own menu", () => {
    renderWith(three(), actions());
    expect(fireEvent.contextMenu(row("a"))).toBe(false); // native menu suppressed
    const menu = screen.getByRole("menu");
    const labels = within(menu).getAllByRole("menuitem").map((b) => b.textContent);
    expect(labels).toEqual(["Open", "Copy username", "Add to favourites", "Move to folder…", "Move to trash"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open" }));
    expect(screen.getByText("opened")).toBeTruthy();
  });

  it("offers copy and website entries only when the item has them", () => {
    const it2 = item("9", "Bank", {
      payload: newItemPayload({ name: "Bank", password: "s3cret", urls: [{ url: "bank.example", match: "domain" }] }),
    });
    renderWith([it2]);
    fireEvent.contextMenu(row("Bank"));
    const labels = within(screen.getByRole("menu")).getAllByRole("menuitem").map((b) => b.textContent);
    expect(labels).toEqual(["Open", "Copy password", "Open bank.example"]);
  });

  it("acts on the whole selection when the clicked row is in it", () => {
    const a = actions();
    renderWith(three(), a);
    fireEvent.click(box("a"));
    fireEvent.click(box("c"));
    fireEvent.contextMenu(row("c"));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByText("2 items selected")).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Open" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Add to favourites" }));
    expect(a.onFavorite).toHaveBeenCalledWith(["1", "3"], true);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.contextMenu(row("a"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move 2 items to trash" }));
    expect(a.onTrash).toHaveBeenCalledWith(["1", "3"]);
  });

  it("acts on just the clicked row when it isn't selected", () => {
    const a = actions();
    renderWith(three(), a);
    fireEvent.click(box("a"));
    fireEvent.contextMenu(row("b"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from favourites" }));
    expect(a.onFavorite).toHaveBeenCalledWith(["2"], false);
  });

  it("moves to a folder from the menu's folder list", () => {
    const a = actions();
    renderWith(three(), a);
    fireEvent.contextMenu(row("a"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to folder…" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "No folder" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Sub/ }));
    expect(a.onMove).toHaveBeenCalledWith(["1"], "f2");
  });

  it("moves the ticked items to the trash with the Delete key", () => {
    const a = actions();
    renderWith(three(), a);
    fireEvent.keyDown(window, { key: "Delete" });
    expect(a.onTrash).not.toHaveBeenCalled(); // nothing ticked or open
    fireEvent.click(box("a"));
    fireEvent.click(box("c"));
    fireEvent.keyDown(window, { key: "Delete" });
    expect(a.onTrash).toHaveBeenCalledWith(["1", "3"]);
  });

  it("moves the open item to the trash with Delete or Cmd+Backspace, but not while typing", () => {
    const a = actions();
    render(
      <MemoryRouter>
        <ItemList items={three()} unsupported={[]} selectedId="2" actions={a} />
        <input aria-label="Field" />
      </MemoryRouter>,
    );
    fireEvent.keyDown(screen.getByLabelText("Field"), { key: "Delete" });
    fireEvent.keyDown(window, { key: "Backspace" });
    expect(a.onTrash).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Backspace", metaKey: true });
    expect(a.onTrash).toHaveBeenCalledWith(["2"]);
    fireEvent.keyDown(document.body, { key: "Delete" });
    expect(a.onTrash).toHaveBeenCalledTimes(2);
  });

  it("closes the menu on Escape without clearing the selection", () => {
    renderWith(three(), actions());
    fireEvent.click(box("a"));
    fireEvent.contextMenu(row("a"));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/1 selected/);
  });
});

describe("webHref", () => {
  it("adds https to bare hosts and refuses non-web schemes", () => {
    expect(webHref("example.com/login")).toBe("https://example.com/login");
    expect(webHref("http://example.com")).toBe("http://example.com/");
    expect(webHref("javascript:alert(1)")).toBeNull();
    expect(webHref("ftp://x")).toBeNull();
    expect(webHref("localhost:8080/app")).toBe("https://localhost:8080/app");
  });

  it("refuses a user name, password or backslash, which make it read like another site than it opens", () => {
    expect(webHref("https://evil.example\\@bank.example/login")).toBeNull();
    expect(webHref("https://bank.example@evil.example/")).toBeNull();
    expect(webHref("bank.example:pw@evil.example")).toBeNull();
    expect(webHref("https:\\\\evil.example")).toBeNull();
  });

  it("refuses an address that opens another host than the row shows (security review 2026-12-24, fifth round)", () => {
    // The row shows no host for the first, and "https" for the others.
    expect(webHref("https:///evil.example/login")).toBeNull();
    expect(webHref("https:/evil.example")).toBeNull();
    expect(webHref("https:evil.example")).toBeNull();
    expect(webHref("https:////evil.example")).toBeNull();
  });

  it("opens the same host written another way", () => {
    expect(webHref("HTTPS://Bank.Example:443/a")).toBe("https://bank.example/a");
    expect(webHref("https://bücher.example/")).toBe("https://xn--bcher-kva.example/");
    expect(webHref("http://[::1]:8080/x")).toBe("http://[::1]:8080/x");
    expect(webHref("http://192.168.1.1/")).toBe("http://192.168.1.1/");
    expect(webHref("bank.example.")).toBe("https://bank.example./");
  });
});
