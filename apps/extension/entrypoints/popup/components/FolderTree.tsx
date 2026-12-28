import { useState, type ReactNode } from "react";
import type { FolderRow, ListRow as Row, VaultOption } from "../../../src/messages";
import { compareFolderNames, compareNames } from "@vault/core";
import { vaultLabel } from "@vault/vault-client";

type Node = { key: string; name: string; children: Node[]; items: Row[]; count: number };

/**
 * How deep folders are drawn nested. A team member can nest them without end, and walking or drawing those level by
 * level runs the browser out of stack (security review 2026-12-23): deeper ones are listed at this level.
 */
const MAX_NESTING = 50;

const byName = (a: { name: string }, b: { name: string }) => compareFolderNames(a.name, b.name);

/**
 * One vault's folders as a tree, with its rows hung on them. Rows whose folder is unknown (deleted,
 * not synced yet) and folders whose parent is unknown go to the root, so nothing disappears.
 */
export function buildTree(vault: VaultOption, folders: readonly FolderRow[], rows: readonly Row[]): Node {
  const root: Node = { key: `v:${vault.id}`, name: vaultLabel(vault.name, vault.kind === "team"), children: [], items: [], count: 0 };
  const nodes = new Map<string, Node>(folders.map((f) => [f.id, { key: `f:${vault.id}:${f.id}`, name: f.name, children: [], items: [], count: 0 }]));
  const parentOf = new Map(folders.map((f) => [f.id, f.parentId]));
  // A parent chain that loops back is treated as having no parent.
  const known = new Map<string, boolean>();
  const loops = (id: string) => {
    const seen = new Set<string>();
    let p: string | null | undefined = id;
    while (p && !seen.has(p) && !known.has(p)) {
      seen.add(p);
      p = parentOf.get(p);
    }
    const looped = !!p && (known.get(p) ?? true);
    for (const s of seen) known.set(s, looped);
    return looped;
  };
  for (const f of folders) {
    const parent = f.parentId && !loops(f.id) ? nodes.get(f.parentId) : undefined;
    (parent ?? root).children.push(nodes.get(f.id)!);
  }
  for (const r of rows) (r.folderId ? (nodes.get(r.folderId) ?? root) : root).items.push(r);
  // From the bottom up: a list of every folder after its parent, read backwards.
  const all = [root];
  for (const n of all) for (const c of n.children) all.push(c);
  for (const n of all.reverse()) {
    n.children.sort(byName);
    n.count = n.children.reduce((sum, c) => sum + c.count, n.items.length);
  }
  return root;
}

/** Names shown in a picker's label before the folder's own: a longer path starts with "…". */
const LABEL_PARENTS = 6;

/** Folders as "Parent / Child" labels, in tree order. */
export function folderLabels(folders: readonly FolderRow[]): { id: string; label: string }[] {
  const ids = new Set(folders.map((f) => f.id));
  const byParent = new Map<string | null, FolderRow[]>();
  for (const f of folders) {
    const parent = f.parentId !== null && ids.has(f.parentId) ? f.parentId : null;
    const siblings = byParent.get(parent);
    if (siblings) siblings.push(f);
    else byParent.set(parent, [f]);
  }
  const below = (parent: string | null, path: string[]) =>
    [...(byParent.get(parent) ?? [])].sort((a, b) => compareNames(b.name, a.name)).map((f) => ({ f, path }));
  const out: { id: string; label: string }[] = [];
  const todo = below(null, []);
  for (let next = todo.pop(); next; next = todo.pop()) {
    const { f, path } = next;
    out.push({ id: f.id, label: [...path, f.name].join(" / ") });
    const own = [...path, f.name];
    todo.push(...below(f.id, own.length > LABEL_PARENTS ? ["…", ...own.slice(-LABEL_PARENTS)] : own));
  }
  return out;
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

  const shown = (n: Node) => n.children.filter((c) => !searching || c.count > 0);
  const contents = (n: Node, level = 1) => (
    <>
      {shown(n).map((c) => group(c, level))}
      {n.items.map(renderRow)}
    </>
  );
  /** From the deepest level drawn on: every open folder below, one after the other, each followed by its rows. */
  const flat = (n: Node) => {
    const out: ReactNode[] = [];
    const todo = shown(n).reverse();
    for (let c = todo.pop(); c; c = todo.pop()) {
      out.push(group(c, MAX_NESTING));
      if (!isOpen(c)) continue;
      out.push(...c.items.map(renderRow));
      todo.push(...shown(c).reverse());
    }
    return out;
  };
  function group(n: Node, level: number): ReactNode {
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
        {open && level < MAX_NESTING && (
          <ul className="plain-list tree-children">
            {level + 1 < MAX_NESTING ? (
              contents(n, level + 1)
            ) : (
              <>
                {flat(n)}
                {n.items.map(renderRow)}
              </>
            )}
          </ul>
        )}
      </li>
    );
  }

  if (trees.length === 1) return <ul className="plain-list">{contents(trees[0]!)}</ul>;
  return <ul className="plain-list">{trees.filter((t) => !searching || t.count > 0).map((t) => group(t, 1))}</ul>;
}
