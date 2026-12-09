import { useState, type ReactNode } from "react";
import type { FolderRow, ItemRow as Row, VaultOption } from "../../../src/messages";
import { compareFolderNames } from "@vault/core";

type Node = { key: string; name: string; children: Node[]; items: Row[]; count: number };

const byName = (a: { name: string }, b: { name: string }) => compareFolderNames(a.name, b.name);

/**
 * One vault's folders as a tree, with its rows hung on them. Rows whose folder is unknown (deleted,
 * not synced yet) and folders whose parent is unknown go to the root, so nothing disappears.
 */
export function buildTree(vault: VaultOption, folders: readonly FolderRow[], rows: readonly Row[]): Node {
  const root: Node = { key: `v:${vault.id}`, name: vault.name, children: [], items: [], count: 0 };
  const nodes = new Map<string, Node>(folders.map((f) => [f.id, { key: `f:${vault.id}:${f.id}`, name: f.name, children: [], items: [], count: 0 }]));
  const parentOf = new Map(folders.map((f) => [f.id, f.parentId]));
  // A parent chain that loops back is treated as having no parent.
  const loops = (id: string) => {
    const seen = new Set<string>();
    for (let p: string | null | undefined = id; p; p = parentOf.get(p)) {
      if (seen.has(p)) return true;
      seen.add(p);
    }
    return false;
  };
  for (const f of folders) {
    const parent = f.parentId && !loops(f.id) ? nodes.get(f.parentId) : undefined;
    (parent ?? root).children.push(nodes.get(f.id)!);
  }
  for (const r of rows) (r.folderId ? (nodes.get(r.folderId) ?? root) : root).items.push(r);
  const finish = (n: Node): number => {
    n.children.sort(byName);
    n.count = n.items.length + n.children.reduce((sum, c) => sum + finish(c), 0);
    return n.count;
  };
  finish(root);
  return root;
}

const STORE_KEY = "vault.toggledFolders";

function loadToggled(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(STORE_KEY) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * The items grouped by vault (when more than one is shown) and by folder. Vault groups start open,
 * folders closed; what the user opens or closes is remembered. A search opens everything and hides
 * folders without a match.
 */
export function FolderTree({
  vaults,
  folders,
  rows,
  searching,
  renderRow,
}: {
  vaults: VaultOption[];
  folders: Record<string, FolderRow[]>;
  rows: Row[];
  searching: boolean;
  renderRow: (row: Row) => ReactNode;
}) {
  const [toggled, setToggled] = useState(loadToggled);
  const toggle = (key: string) =>
    setToggled((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify([...next]));
      } catch {
        // Not remembered; it still works for now.
      }
      return next;
    });

  const trees = vaults.map((v) => buildTree(v, folders[v.id] ?? [], rows.filter((r) => r.vault === v.id)));
  const isOpen = (n: Node) => searching || (n.key.startsWith("v:") ? !toggled.has(n.key) : toggled.has(n.key));

  const contents = (n: Node) => (
    <>
      {n.children.filter((c) => !searching || c.count > 0).map(group)}
      {n.items.map(renderRow)}
    </>
  );
  function group(n: Node) {
    const open = isOpen(n);
    return (
      <li key={n.key} className={n.key.startsWith("v:") ? "tree-group tree-vault" : "tree-group"}>
        <button type="button" className="tree-toggle" aria-expanded={open} onClick={() => toggle(n.key)} disabled={searching}>
          <span className="tree-caret" aria-hidden="true">
            {open ? "▾" : "▸"}
          </span>
          <span className="tree-name">{n.name}</span>
          <span className="tree-count">{n.count}</span>
        </button>
        {open && <ul className="plain-list tree-children">{contents(n)}</ul>}
      </li>
    );
  }

  if (trees.length === 1) return <ul className="plain-list">{contents(trees[0]!)}</ul>;
  return <ul className="plain-list">{trees.filter((t) => !searching || t.count > 0).map(group)}</ul>;
}
