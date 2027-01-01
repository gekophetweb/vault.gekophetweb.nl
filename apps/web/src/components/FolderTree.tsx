import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent, type MouseEvent } from "react";
import { drawn, quotedName, type DecryptedFolder } from "@vault/vault-client";
import { compareFolderNames } from "@vault/core";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { canDrop, canMoveFolders, currentDrag, endDrag, startDrag, topFolders, type Drag } from "./dnd";

export type FolderNode = DecryptedFolder & { children: FolderNode[]; depth: number };

/**
 * How deep folders are drawn nested. Anyone who can write in a team can nest folders without end, and drawing or
 * walking those level by level runs the browser out of stack (security review 2026-12-23): deeper ones are listed at
 * this level, and nothing here walks a tree by recursion.
 */
export const MAX_NESTING = 50;

/** Every folder of a tree in screen order; not what is below the folders `skip` picks. */
export function flatten(nodes: readonly FolderNode[], skip?: (n: FolderNode) => boolean): FolderNode[] {
  const out: FolderNode[] = [];
  const todo = [...nodes].reverse();
  for (let n = todo.pop(); n; n = todo.pop()) {
    out.push(n);
    if (!skip?.(n)) for (let i = n.children.length - 1; i >= 0; i--) todo.push(n.children[i]!);
  }
  return out;
}

/** Live folders as a tree, sorted by name. Folders whose parent is gone sit at the top. */
export function buildTree(folders: readonly DecryptedFolder[]): FolderNode[] {
  const live = folders.filter((f) => f.deletedAt === null);
  const ids = new Set(live.map((f) => f.id));
  const byParent = new Map<string | null, DecryptedFolder[]>();
  for (const f of live) {
    const p = f.parentId !== null && ids.has(f.parentId) ? f.parentId : null;
    const siblings = byParent.get(p);
    if (siblings) siblings.push(f);
    else byParent.set(p, [f]);
  }
  const byName = (a: DecryptedFolder, b: DecryptedFolder) => compareFolderNames(a.name, b.name);
  const seen = new Set<string>();
  const node = (f: DecryptedFolder, depth: number): FolderNode => {
    seen.add(f.id);
    return { ...f, depth, children: [] };
  };
  /** The folder with everything below it. */
  const grow = (f: DecryptedFolder): FolderNode => {
    const root = node(f, 0);
    const todo = [root];
    for (let n = todo.pop(); n; n = todo.pop()) {
      const depth = n.depth + 1;
      n.children = (byParent.get(n.id) ?? []).filter((c) => !seen.has(c.id)).sort(byName).map((c) => node(c, depth));
      for (const c of n.children) todo.push(c);
    }
    return root;
  };
  const roots = (byParent.get(null) ?? []).map(grow);
  // Folders whose parents form a cycle (possible with concurrent moves) never reach the root:
  // show them at the top level instead of losing them.
  for (const f of [...live].sort(byName)) {
    if (!seen.has(f.id)) roots.push(grow(f));
  }
  return roots.sort(byName);
}

/** The node of a folder in a tree from buildTree, or undefined when it isn't there (deleted, unknown). */
export function findFolder(nodes: readonly FolderNode[], id: string): FolderNode | undefined {
  return flatten(nodes).find((n) => n.id === id);
}

/** A folder's id and the ids of every folder below it. */
export function subtreeIds(node: FolderNode): string[] {
  return flatten([node]).map((n) => n.id);
}

/** Flattened, indented options for a "Move to" select. */
export function folderOptions(folders: readonly DecryptedFolder[]): { id: string; label: string }[] {
  return flatten(buildTree(folders)).map((n) => ({ id: n.id, label: `${"  ".repeat(Math.min(n.depth, MAX_NESTING))}${drawn(n.name)}` }));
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

type Editing = { kind: "new"; parentId: string | null } | { kind: "rename"; id: string } | null;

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
  /**
   * Folders dropped on another folder, or moved with "Move to" (null: the top level). `ids` holds
   * only the top folders of a selection: subfolders travel with their parent.
   */
  onMoveFolders?: (ids: string[], parentId: string | null) => Promise<void> | void;
};

/** The open context menu: on some folders, or on the "Folders" heading (ids empty). */
type Menu = { x: number; y: number; ids: string[]; view: "main" | "move"; trigger: HTMLElement | null };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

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

/**
 * Nested folders: select, add a subfolder, rename, move, delete (items move up to the parent).
 * Right click (or ⋯, the menu key, Shift+F10) opens the folder's menu. Ctrl/Cmd-click picks
 * folders, Shift-click a range; picked folders drag and move together.
 */
export function FolderTree({ folders, selected, onSelect, onCreate, onRename, onDelete, onMoveItems, onMoveFolders }: Props) {
  const [editing, setEditing] = useState<Editing>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  /** The drop target under the pointer ("" for the top level), for its highlight. */
  const [over, setOver] = useState<string | null>(null);
  const [collapsed, toggleCollapsed] = useCollapsed();
  const [pickedRaw, setPicked] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const tree = buildTree(folders);
  const dndOn = !!onMoveItems || !!onMoveFolders;

  /** Folders in screen order (collapsed subfolders left out), for Shift ranges. */
  const isCollapsed = (n: FolderNode) => collapsed.has(n.id);
  const order = flatten(tree, isCollapsed).map((n) => n.id);
  // Folders deleted or hidden meanwhile drop out of the selection.
  const picked = new Set(order.filter((id) => pickedRaw.has(id)));
  const pickedIds = order.filter((id) => picked.has(id));
  const nameOf = (id: string) => folders.find((f) => f.id === id)?.name ?? "";

  const toggle = (id: string, range: boolean) => {
    const next = new Set(picked);
    const from = anchor.current ? order.indexOf(anchor.current) : -1;
    if (range && from >= 0) {
      const to = order.indexOf(id);
      for (const x of order.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(x);
    } else {
      if (!next.delete(id)) next.add(id);
      anchor.current = id;
    }
    setPicked(next);
  };

  const onNameClick = (e: MouseEvent, id: string) => {
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      e.preventDefault();
      // The folder that was open counts as picked, so Ctrl-click adds to it.
      if (picked.size === 0 && selected && selected !== id && order.includes(selected) && !e.shiftKey) {
        setPicked(new Set([selected, id]));
        anchor.current = id;
        return;
      }
      if (e.shiftKey && !anchor.current && selected) anchor.current = selected;
      toggle(id, e.shiftKey);
      return;
    }
    anchor.current = id;
    if (pickedRaw.size > 0) setPicked(new Set());
    onSelect(id);
  };

  const accepts = (drag: Drag | null, target: DropTarget) =>
    !!drag && (drag.kind === "items" ? !!onMoveItems : !!onMoveFolders) && canDrop(folders, drag, target);

  const moveFolders = (ids: string[], parentId: string | null) => {
    const top = topFolders(folders, ids);
    if (canMoveFolders(folders, top, parentId)) void onMoveFolders?.(top, parentId);
  };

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
        else moveFolders(drag!.ids, target);
      },
    };
  };

  const menuRef = useRef(menu);
  menuRef.current = menu;
  /** Closes the menu and puts focus back where it was opened from. */
  const closeMenu = useCallback(() => {
    const trigger = menuRef.current?.trigger;
    setMenu(null);
    if (trigger?.isConnected) trigger.focus();
  }, []);

  /** Right click (or the menu key / Shift+F10): on a picked folder it acts on all picked ones. */
  const openMenu = (e: MouseEvent<HTMLElement>, id: string | null) => {
    e.preventDefault();
    e.stopPropagation();
    let { clientX: x, clientY: y } = e;
    if (x === 0 && y === 0) {
      // From the keyboard: no pointer position, so open under the row.
      const r = e.currentTarget.getBoundingClientRect();
      x = r.left + 16;
      y = r.bottom;
    }
    const ids = id === null ? [] : picked.has(id) ? pickedIds : [id];
    const trigger = (e.target as HTMLElement).closest<HTMLElement>("button") ?? e.currentTarget;
    setMenu({ x, y, ids, view: "main", trigger });
  };

  /** Runs a menu choice: the menu closes first, so focus is back on the folder. */
  const choose = (fn: () => unknown) => () => {
    closeMenu();
    void fn();
  };

  const menuEntries = (m: Menu): MenuEntry[] => {
    const out: MenuEntry[] = [];
    if (m.ids.length === 0) {
      out.push({ kind: "item", label: "New folder", onSelect: choose(() => setEditing({ kind: "new", parentId: null })) });
      if (picked.size > 0) {
        out.push({ kind: "separator" }, { kind: "item", label: "Clear selection", onSelect: choose(() => setPicked(new Set())) });
      }
      return out;
    }
    const ids = m.ids.filter((id) => folders.some((f) => f.id === id));
    if (ids.length === 0) return [];
    const many = ids.length > 1;
    const what = many ? plural(ids.length, "folder") : `"${drawn(nameOf(ids[0]!))}"`;

    if (m.view === "move" && onMoveFolders) {
      out.push({ kind: "heading", label: `Move ${what} to` });
      out.push({
        kind: "item",
        label: "Top level",
        disabled: !canMoveFolders(folders, ids, null),
        onSelect: choose(() => moveFolders(ids, null)),
      });
      for (const f of folderOptions(folders)) {
        out.push({
          kind: "item",
          label: f.label.replace(/^ +/, (s) => " ".repeat(s.length * 2)),
          disabled: !canMoveFolders(folders, ids, f.id),
          onSelect: choose(() => moveFolders(ids, f.id)),
        });
      }
      out.push({ kind: "separator" }, { kind: "item", label: "‹ Back", onSelect: () => setMenu({ ...m, view: "main" }) });
      return out;
    }

    if (many) {
      out.push({ kind: "heading", label: `${plural(ids.length, "folder")} selected` });
    } else {
      const id = ids[0]!;
      const hasChildren = folders.some((f) => f.parentId === id && f.deletedAt === null);
      out.push(
        { kind: "item", label: "Open", onSelect: choose(() => onSelect(id)) },
        { kind: "item", label: "Add subfolder", onSelect: choose(() => setEditing({ kind: "new", parentId: id })) },
        { kind: "item", label: "Rename", onSelect: choose(() => setEditing({ kind: "rename", id })) },
      );
      if (hasChildren) {
        out.push({
          kind: "item",
          label: collapsed.has(id) ? "Expand" : "Collapse",
          onSelect: choose(() => toggleCollapsed(id)),
        });
      }
    }
    if (onMoveFolders) out.push({ kind: "item", label: "Move to…", onSelect: () => setMenu({ ...m, view: "move" }) });
    out.push(
      { kind: "separator" },
      {
        kind: "item",
        label: many ? `Delete ${plural(ids.length, "folder")}` : "Delete",
        danger: true,
        onSelect: choose(async () => {
          const question = many
            ? `Delete ${plural(ids.length, "folder")}? Their items and subfolders move up one level.`
            : `Delete the folder "${quotedName(nameOf(ids[0]!)) || "Untitled"}"? Its items and subfolders move up one level.`;
          if (!window.confirm(question)) return;
          for (const id of ids) await onDelete(id);
          setPicked((p) => new Set([...p].filter((x) => !ids.includes(x))));
        }),
      },
    );
    if (many) out.push({ kind: "separator" }, { kind: "item", label: "Clear selection", onSelect: choose(() => setPicked(new Set())) });
    return out;
  };

  const render = (nodes: FolderNode[], level = 1) => (
    <ul className="folder-list" role="group">
      {(level < MAX_NESTING ? nodes : flatten(nodes, isCollapsed)).map((n) => (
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
              className={[
                "folder-row",
                selected === n.id ? "selected" : "",
                picked.has(n.id) ? "picked" : "",
                over === n.id ? "drop-over" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              onContextMenu={(e) => openMenu(e, n.id)}
              {...dropZone(n.id)}
            >
              {n.children.length > 0 ? (
                <button
                  type="button"
                  className="folder-toggle"
                  aria-label={`${collapsed.has(n.id) ? "Expand" : "Collapse"} ${drawn(n.name)}`}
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
                aria-pressed={picked.size > 0 ? picked.has(n.id) : undefined}
                onClick={(e) => onNameClick(e, n.id)}
                onAuxClick={(e) => e.preventDefault()}
                draggable={!!onMoveFolders}
                onDragStart={(e) => {
                  if (!onMoveFolders) return;
                  setMenu(null);
                  startDrag(e, { kind: "folders", ids: picked.has(n.id) ? topFolders(folders, pickedIds) : [n.id] });
                }}
                onDragEnd={() => {
                  endDrag();
                  setOver(null);
                }}
              >
                {drawn(n.name)}
                {n.localOnly && <span className="badge badge-danger">Not synced</span>}
              </button>
              <button
                type="button"
                className="btn btn-icon btn-quiet"
                aria-label={`Actions for ${drawn(n.name)}`}
                aria-haspopup="menu"
                aria-expanded={!!menu && menu.ids.includes(n.id)}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  const ids = picked.has(n.id) ? pickedIds : [n.id];
                  setMenu({ x: r.left, y: r.bottom, ids, view: "main", trigger: e.currentTarget });
                }}
              >
                ⋯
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
          {level < MAX_NESTING && n.children.length > 0 && !collapsed.has(n.id) && render(n.children, level + 1)}
        </li>
      ))}
    </ul>
  );

  return (
    <nav
      className="folders"
      aria-label="Folders"
      onKeyDown={(e) => {
        if (e.key === "Escape" && picked.size > 0) setPicked(new Set());
      }}
    >
      <div
        className={`folders-head ${over === "" ? "drop-over" : ""}`}
        {...dropZone(null)}
        onContextMenu={(e) => openMenu(e, null)}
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
      {/* Below the list, so picking a folder doesn't shift the rows under the pointer. */}
      {picked.size > 0 && (
        <div className="folder-pick-bar">
          <span role="status">
            {plural(picked.size, "folder")} selected{onMoveFolders ? ", drag to move" : ""}
          </span>
          <button type="button" className="btn btn-small btn-quiet" onClick={() => setPicked(new Set())}>
            Clear
          </button>
        </div>
      )}
      {menu && (
        <ContextMenu
          key={`${menu.view}:${menu.ids.join(",")}:${menu.x},${menu.y}`}
          x={menu.x}
          y={menu.y}
          label={menu.ids.length === 0 ? "Folders" : menu.ids.length > 1 ? "Selected folders" : "Folder"}
          entries={menuEntries(menu)}
          onClose={closeMenu}
        />
      )}
    </nav>
  );
}
