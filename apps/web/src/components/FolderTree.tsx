import { useState, type FormEvent } from "react";
import type { DecryptedFolder } from "@vault/vault-client";

export type FolderNode = DecryptedFolder & { children: FolderNode[]; depth: number };

/** Live folders as a tree, sorted by name. Folders whose parent is gone sit at the top. */
export function buildTree(folders: readonly DecryptedFolder[]): FolderNode[] {
  const live = folders.filter((f) => f.deletedAt === null);
  const ids = new Set(live.map((f) => f.id));
  const byParent = new Map<string | null, DecryptedFolder[]>();
  for (const f of live) {
    const p = f.parentId !== null && ids.has(f.parentId) ? f.parentId : null;
    byParent.set(p, [...(byParent.get(p) ?? []), f]);
  }
  const byName = (a: DecryptedFolder, b: DecryptedFolder) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  const seen = new Set<string>();
  const node = (f: DecryptedFolder, depth: number): FolderNode => {
    seen.add(f.id);
    return { ...f, depth, children: walk(f.id, depth + 1) };
  };
  const walk = (parent: string | null, depth: number): FolderNode[] =>
    (byParent.get(parent) ?? [])
      .filter((f) => !seen.has(f.id))
      .sort(byName)
      .map((f) => (seen.has(f.id) ? null : node(f, depth)))
      .filter((n): n is FolderNode => n !== null);
  const roots = walk(null, 0);
  // Folders whose parents form a cycle (possible with concurrent moves) never reach the root:
  // show them at the top level instead of losing them.
  for (const f of [...live].sort(byName)) {
    if (!seen.has(f.id)) roots.push(node(f, 0));
  }
  return roots.sort(byName);
}

/** Flattened, indented options for a "Move to" select. */
export function folderOptions(folders: readonly DecryptedFolder[]): { id: string; label: string }[] {
  const out: { id: string; label: string }[] = [];
  const visit = (nodes: FolderNode[]) => {
    for (const n of nodes) {
      out.push({ id: n.id, label: `${"  ".repeat(n.depth)}${n.name}` });
      visit(n.children);
    }
  };
  visit(buildTree(folders));
  return out;
}

type Editing = { kind: "new"; parentId: string | null } | { kind: "rename"; id: string } | null;

type Props = {
  folders: readonly DecryptedFolder[];
  selected: string | null;
  onSelect: (id: string) => void;
  onCreate: (name: string, parentId: string | null) => Promise<void> | void;
  onRename: (id: string, name: string) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
};

function NameForm({
  initial,
  label,
  onSubmit,
  onCancel,
}: {
  initial: string;
  label: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) onSubmit(name.trim());
  };
  return (
    <form className="folder-form" onSubmit={submit}>
      <input
        aria-label={label}
        value={name}
        autoFocus
        maxLength={200}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
        }}
      />
      <button type="submit" className="btn btn-small btn-primary">
        Save
      </button>
      <button type="button" className="btn btn-small btn-quiet" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

/** Nested folders: select, add a subfolder, rename, delete (items move up to the parent). */
export function FolderTree({ folders, selected, onSelect, onCreate, onRename, onDelete }: Props) {
  const [editing, setEditing] = useState<Editing>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const tree = buildTree(folders);

  const render = (nodes: FolderNode[]) => (
    <ul className="folder-list" role="group">
      {nodes.map((n) => (
        <li key={n.id}>
          {editing?.kind === "rename" && editing.id === n.id ? (
            <NameForm
              initial={n.name}
              label="Folder name"
              onCancel={() => setEditing(null)}
              onSubmit={async (name) => {
                setEditing(null);
                await onRename(n.id, name);
              }}
            />
          ) : (
            <div className={`folder-row ${selected === n.id ? "selected" : ""}`}>
              <button
                type="button"
                className="folder-name"
                aria-current={selected === n.id ? "true" : undefined}
                onClick={() => onSelect(n.id)}
              >
                {n.name}
                {n.localOnly && <span className="badge badge-danger">Not synced</span>}
              </button>
              <button
                type="button"
                className="btn btn-icon btn-quiet"
                aria-label={`Actions for ${n.name}`}
                aria-expanded={menu === n.id}
                onClick={() => setMenu(menu === n.id ? null : n.id)}
              >
                ⋯
              </button>
            </div>
          )}
          {menu === n.id && (
            <div className="folder-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  setEditing({ kind: "new", parentId: n.id });
                }}
              >
                Add subfolder
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  setEditing({ kind: "rename", id: n.id });
                }}
              >
                Rename
              </button>
              <button
                type="button"
                role="menuitem"
                className="danger"
                onClick={async () => {
                  setMenu(null);
                  if (window.confirm(`Delete the folder "${n.name}"? Its items and subfolders move up one level.`)) {
                    await onDelete(n.id);
                  }
                }}
              >
                Delete
              </button>
            </div>
          )}
          {editing?.kind === "new" && editing.parentId === n.id && (
            <NameForm
              initial=""
              label="New subfolder name"
              onCancel={() => setEditing(null)}
              onSubmit={async (name) => {
                setEditing(null);
                await onCreate(name, n.id);
              }}
            />
          )}
          {n.children.length > 0 && render(n.children)}
        </li>
      ))}
    </ul>
  );

  return (
    <nav className="folders" aria-label="Folders">
      <div className="folders-head">
        <h2>Folders</h2>
        <button
          type="button"
          className="btn btn-small btn-quiet"
          onClick={() => setEditing({ kind: "new", parentId: null })}
        >
          New folder
        </button>
      </div>
      {editing?.kind === "new" && editing.parentId === null && (
        <NameForm
          initial=""
          label="New folder name"
          onCancel={() => setEditing(null)}
          onSubmit={async (name) => {
            setEditing(null);
            await onCreate(name, null);
          }}
        />
      )}
      {tree.length > 0 ? render(tree) : <p className="hint">No folders yet.</p>}
    </nav>
  );
}
