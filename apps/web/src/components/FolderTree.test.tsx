import { describe, expect, it, vi } from "vitest";
import { createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import type { DecryptedFolder } from "@vault/vault-client";
import { buildTree, folderOptions, FolderTree } from "./FolderTree";
import { FOLDER_MIME } from "./dnd";

const folder = (id: string, name: string, parentId: string | null, deletedAt: string | null = null): DecryptedFolder => ({
  id,
  name,
  parentId,
  revision: 1,
  version: id,
  updatedAt: "2026-11-27T00:00:00Z",
  deletedAt,
});

describe("buildTree", () => {
  it("puts folders starting with ~ last, at every level", () => {
    const tree = buildTree([folder("z", "~Archive", null), folder("a", "Work", null), folder("b", "~Old", "a"), folder("c", "Clients", "a")]);
    expect(tree.map((n) => n.name)).toEqual(["Work", "~Archive"]);
    expect(tree[0]!.children.map((n) => n.name)).toEqual(["Clients", "~Old"]);
  });

  it("nests folders under their parents and sorts by name", () => {
    const tree = buildTree([folder("a", "Work", null), folder("b", "Clients", "a"), folder("c", "Admin", "a"), folder("d", "Home", null)]);
    expect(tree.map((n) => n.name)).toEqual(["Home", "Work"]);
    expect(tree[1]!.children.map((n) => n.name)).toEqual(["Admin", "Clients"]);
    expect(tree[1]!.children[0]!.depth).toBe(1);
  });

  it("puts folders whose parent is gone at the top level", () => {
    const tree = buildTree([folder("a", "Gone", null, "2026-11-01T00:00:00Z"), folder("b", "Orphan", "a")]);
    expect(tree.map((n) => n.name)).toEqual(["Orphan"]);
  });

  it("attaches folders in a parent cycle to the root instead of dropping them", () => {
    const folders = [folder("a", "Loop A", "b"), folder("b", "Loop B", "a"), folder("c", "Self", "c"), folder("d", "Plain", null)];
    const tree = buildTree(folders);
    const all = folderOptions(folders).map((o) => o.label.trim());
    expect(all.sort()).toEqual(["Loop A", "Loop B", "Plain", "Self"]);
    expect(tree.map((n) => n.name)).toContain("Self");
    expect(tree.map((n) => n.name)).toContain("Plain");
    // Each folder appears exactly once.
    expect(new Set(all).size).toBe(4);
  });
});

describe("FolderTree menu and selection", () => {
  // Work > Clients ; Home
  const folders = [folder("w", "Work", null), folder("c", "Clients", "w"), folder("h", "Home", null)];
  const setup = () => {
    const props = {
      folders,
      selected: null,
      onSelect: vi.fn(),
      onCreate: vi.fn(),
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onMoveFolders: vi.fn(),
    };
    render(<FolderTree {...props} />);
    return props;
  };
  const name = (n: string) => screen.getByRole("button", { name: n });

  it("replaces the browser menu on a folder with the folder's own options", () => {
    const props = setup();
    const ev = createEvent.contextMenu(name("Work"));
    fireEvent(name("Work"), ev);
    expect(ev.defaultPrevented).toBe(true);
    const menu = screen.getByRole("menu", { name: "Folder" });
    const labels = within(menu).getAllByRole("menuitem").map((b) => b.textContent);
    expect(labels).toEqual(["Open", "Add subfolder", "Rename", "Collapse", "Move to…", "Delete"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open" }));
    expect(props.onSelect).toHaveBeenCalledWith("w");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("offers only valid places in Move to", () => {
    const props = setup();
    fireEvent.contextMenu(name("Work"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Top level" }).hasAttribute("disabled")).toBe(true);
    expect(within(menu).getByRole("menuitem", { name: /Clients/ }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Home" }));
    expect(props.onMoveFolders).toHaveBeenCalledWith(["w"], "h");
  });

  it("picks folders with Ctrl/Shift-click and acts on all of them", () => {
    const props = setup();
    // Shown in order Home, Work, Clients: a Shift range takes in all three.
    fireEvent.click(name("Home"), { ctrlKey: true });
    fireEvent.click(name("Clients"), { shiftKey: true });
    expect(screen.getByRole("status").textContent).toMatch(/3 folders selected/);
    fireEvent.click(name("Work"), { ctrlKey: true });
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toMatch(/2 folders selected/);
    fireEvent.contextMenu(name("Home"));
    const menu = screen.getByRole("menu", { name: "Selected folders" });
    expect(within(menu).getByText("2 folders selected")).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Move to…" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Work" }));
    expect(props.onMoveFolders).toHaveBeenCalledWith(["h", "c"], "w");
  });

  it("drags all picked folders, leaving out subfolders of picked ones", () => {
    setup();
    fireEvent.click(name("Work"), { ctrlKey: true });
    fireEvent.click(name("Clients"), { ctrlKey: true });
    const setData = vi.fn();
    fireEvent.dragStart(name("Clients"), { dataTransfer: { clearData: vi.fn(), setData, effectAllowed: "" } });
    expect(setData).toHaveBeenCalledWith(FOLDER_MIME, JSON.stringify(["w"]));
  });

  it("a plain click opens the folder and clears the selection", () => {
    const props = setup();
    fireEvent.click(name("Work"), { ctrlKey: true });
    fireEvent.click(name("Home"));
    expect(props.onSelect).toHaveBeenCalledWith("h");
    expect(screen.queryByRole("status")).toBeNull();
  });
});
