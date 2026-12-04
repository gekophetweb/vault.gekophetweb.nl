import { useEffect, useState, type DragEvent, type FormEvent } from "react";
import type { DecryptedFolder } from "@vault/vault-client";
import { canDrop, canMoveFolder, currentDrag, endDrag, isWithin, startDrag, type Drag } from "./dnd";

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

export const COLLAPSED_FOLDERS_KEY = "vault.collapsedFolders";

function readCollapsed(): Set<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/** Folder ids whose subfolders are hidden, remembered across visits. */
function useCollapsed(): [Set<string>, (id: string) => void] {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify([...collapsed]));
    } catch {
      // Storage unavailable: the state just isn't remembered.
    }
  }, [collapsed]);
  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return [collapsed, toggle];
}

type Editing =
  | { kind: "new"; parentId: string | null }
  | { kind: "rename"; id: string }
  | { kind: "move"; id: string }
  | null;

/** Where a dragged item or folder lands: a folder id, or null for the top level / no folder. */
export type DropTarget = string | null;

type Props = {
  folders: readonly DecryptedFolder[];
  selected: string | null;
  onSelect: (id: string) => void;
  onCreate: (name: string, parentId: string | null) => Promise<void> | void;
  onRename: (id: string, name: string) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
  /** Items dropped on a folder (null: dropped on the "Folders" heading, out of any folder). */
  onMoveItems?: (ids: string[], folderId: string | null) => Promise<void> | void;
  /** A folder dropped on another folder, or moved with "Move to" (null: the top level). */
  onMoveFolder?: (id: string, parentId: string | null) => Promise<void> | void;
};

function MoveForm({
  folders,
  id,
  onSubmit,
  onCancel,
}: {
  folders: readonly DecryptedFolder[];
  id: string;
  onSubmit: (parentId: string | null) => void;
  onCancel: () => void;
}) {
  const current = folders.find((f) => f.id === id)?.parentId ?? null;
  const [to, setTo] = useState(current ?? "");
  const options = folderOptions(folders).filter((o) => !isWithin(folders, o.id, id));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parentId = to === "" ? null : to;
    if (canMoveFolder(folders, id, parentId)) onSubmit(parentId);
    else onCancel();
  };
  return (
    <form className="folder-form" onSubmit={submit}>
      <select
        aria-label="Move folder to"
        value={to}
        autoFocus
        onChange={(e) => setTo(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
        }}
      >
        <option value="">Top level</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
      <button type="submit" className="btn btn-small btn-primary">
        Move
      </button>
      <button type="button" className="btn btn-small btn-quiet" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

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
export function FolderTree({ folders, selected, onSelect, onCreate, onRename, onDelete, onMoveItems, onMoveFolder }: Props) {
  const [editing, setEditing] = useState<Editing>(null);
  const [menu, setMenu] = useState<string | null>(null);
  /** The drop target under the pointer ("" for the top level), for its highlight. */
  const [over, setOver] = useState<string | null>(null);
  const [collapsed, toggleCollapsed] = useCollapsed();
  const tree = buildTree(folders);
  const dndOn = !!onMoveItems || !!onMoveFolder;

  const accepts = (drag: Drag | null, target: DropTarget) =>
    !!drag && (drag.kind === "items" ? !!onMoveItems : !!onMoveFolder) && canDrop(folders, drag, target);

  /** Drop-target handlers for a folder row (or the heading, with target null). */
  const dropZone = (target: DropTarget) => {
    if (!dndOn) return {};
    const key = target ?? "";
    return {
      onDragOver: (e: DragEvent) => {
        if (!accepts(currentDrag(e), target)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        if (over !== key) setOver(key);
      },
      onDragLeave: (e: DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null) && over === key) setOver(null);
      },
      onDrop: (e: DragEvent) => {
        const drag = currentDrag(e);
        setOver(null);
        endDrag();
        if (!accepts(drag, target)) return;
        e.preventDefault();
        if (drag!.kind === "items") void onMoveItems?.(drag!.ids, target);
        else void onMoveFolder?.(drag!.id, target);
      },
    };
  };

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
            <div
              className={`folder-row ${selected === n.id ? "selected" : ""} ${over === n.id ? "drop-over" : ""}`}
              {...dropZone(n.id)}
            >
              {n.children.length > 0 ? (
                <button
                  type="button"
                  className="folder-toggle"
                  aria-label={`${collapsed.has(n.id) ? "Expand" : "Collapse"} ${n.name}`}
                  aria-expanded={!collapsed.has(n.id)}
                  onClick={() => toggleCollapsed(n.id)}
                >
                  <span aria-hidden="true">{collapsed.has(n.id) ? "▸" : "▾"}</span>
                </button>
              ) : (
                <span className="folder-toggle" aria-hidden="true" />
              )}
              <button
                type="button"
                className="folder-name"
                aria-current={selected === n.id ? "true" : undefined}
                onClick={() => onSelect(n.id)}
                draggable={!!onMoveFolder}
                onDragStart={(e) => {
                  if (!onMoveFolder) return;
                  setMenu(null);
                  startDrag(e, { kind: "folder", id: n.id });
                }}
                onDragEnd={() => {
                  endDrag();
                  setOver(null);
                }}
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
              {onMoveFolder && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenu(null);
                    setEditing({ kind: "move", id: n.id });
                  }}
                >
                  Move to…
                </button>
              )}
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
          {editing?.kind === "move" && editing.id === n.id && (
            <MoveForm
              folders={folders}
              id={n.id}
              onCancel={() => setEditing(null)}
              onSubmit={async (parentId) => {
                setEditing(null);
                await onMoveFolder?.(n.id, parentId);
              }}
            />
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
          {n.children.length > 0 && !collapsed.has(n.id) && render(n.children)}
        </li>
      ))}
    </ul>
  );

  return (
    <nav className="folders" aria-label="Folders">
      <div
        className={`folders-head ${over === "" ? "drop-over" : ""}`}
        {...dropZone(null)}
        title={dndOn ? "Drop here to move to the top level" : undefined}
      >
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
