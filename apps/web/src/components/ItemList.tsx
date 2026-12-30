import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { compareNames } from "@vault/core";
import type { DecryptedItem, UnsupportedItem } from "@vault/vault-client";
import { drawn, hidesHost, urlHost } from "@vault/vault-client";
import { copyWithAutoClear } from "../clipboard";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { endDrag, startDrag } from "./dnd";
import { flatten, MAX_NESTING, type FolderNode } from "./FolderTree";

/** Favourites first, then by name (case-insensitive), then newest first. */
export function sortItems(items: readonly DecryptedItem[]): DecryptedItem[] {
  return [...items].sort((a, b) => {
    if (a.payload.favorite !== b.payload.favorite) return a.payload.favorite ? -1 : 1;
    const n = compareNames(a.payload.name, b.payload.name);
    return n !== 0 ? n : b.updatedAt.localeCompare(a.updatedAt);
  });
}

/** The folder a list shows, with its subfolders: their items are listed too, under their folder. */
export type ItemTree = { folderId: string; children: readonly FolderNode[] };

export type ListRow =
  | { kind: "item"; item: DecryptedItem; depth: number }
  | { kind: "folder"; folder: FolderNode; depth: number; count: number; collapsed: boolean };

/**
 * The list as rows. Without a tree: the items, sorted. With one: the folder's own items first, then
 * each subfolder (by name) as a heading followed by its items and its own subfolders, one level of
 * indent deeper. Subfolders with nothing in them or below are left out. A collapsed subfolder keeps its
 * heading (and count) but hides what is in it.
 */
export function listRows(
  items: readonly DecryptedItem[],
  tree?: ItemTree,
  collapsed: ReadonlySet<string> = new Set(),
): ListRow[] {
  if (!tree) return sortItems(items).map((item) => ({ kind: "item", item, depth: 0 }));
  const byFolder = new Map<string | null, DecryptedItem[]>();
  for (const i of items) {
    const there = byFolder.get(i.folderId);
    if (there) there.push(i);
    else byFolder.set(i.folderId, [i]);
  }
  const own = (folderId: string, depth: number): ListRow[] =>
    sortItems(byFolder.get(folderId) ?? []).map((item) => ({ kind: "item", item, depth }));
  // Items in a folder and everything below it, collapsed or not.
  // From the bottom up, without recursion (see MAX_NESTING).
  const total = new Map<string, number>();
  for (const f of flatten(tree.children).reverse()) {
    total.set(f.id, f.children.reduce((n, c) => n + total.get(c.id)!, byFolder.get(f.id)?.length ?? 0));
  }
  const top = tree.children[0]?.depth ?? 0;
  const rows = own(tree.folderId, 0);
  for (const folder of flatten(tree.children, (f) => collapsed.has(f.id))) {
    const count = total.get(folder.id)!;
    if (count === 0) continue;
    const depth = folder.depth - top;
    const shut = collapsed.has(folder.id);
    rows.push({ kind: "folder", folder, depth, count, collapsed: shut });
    if (!shut) for (const row of own(folder.id, depth + 1)) rows.push(row);
  }
  return rows;
}

/** Indents a row of a folder tree. */
const depthStyle = (depth: number): CSSProperties | undefined =>
  depth > 0 ? ({ "--depth": Math.min(depth, MAX_NESTING) } as CSSProperties) : undefined;

export const itemPath = (id: string) => `/vault/item/${id}`;

function subtitle(i: DecryptedItem): string {
  const host = i.payload.urls[0] ? urlHost(i.payload.urls[0].url) : "";
  return [drawn(i.payload.username ?? ""), drawn(host)].filter(Boolean).join(", ");
}

/** An item's name as lists show it. */
export const itemName = (i: DecryptedItem): string => drawn(i.payload.name) || "Untitled";

/** A stored URL as a link to open, or null when it isn't a web address (no javascript: and the like). */
export function webHref(url: string): string | null {
  // A backslash or a user name makes the URL read like another site than the one it opens (security review
  // 2026-12-21, finding 5): "https://evil.example\@bank.example" opens evil.example. So does a percent-encoded host.
  if (hidesHost(url)) return null;
  // "host:8080" is a host and port, not a scheme.
  const withScheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(url) ? url : `https://${url}`;
  try {
    const u = new URL(withScheme);
    if (u.username !== "" || u.password !== "") return null;
    // Nor one whose host the row doesn't show: "https:///evil.example" opens evil.example, and the row shows no host at
    // all (security review 2026-12-24, fifth round). Both parsed, so another spelling of the same host is fine.
    const shown = urlHost(url);
    if (new URL(`https://${shown.includes(":") ? `[${shown}]` : shown}`).hostname !== u.hostname) return null;
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Focus is in something that edits text, where Delete/Backspace belong to the field. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit", "reset"].includes(target.type);
}

/** What can be done to the listed items (from the context menu and the selection bar). */
export type ItemActions = {
  onFavorite: (ids: string[], favorite: boolean) => Promise<void> | void;
  onTrash: (ids: string[]) => Promise<void> | void;
  /** Folders the items can move to (one space only); null is "no folder". */
  onMove?: (ids: string[], folderId: string | null) => Promise<void> | void;
  moveTargets?: readonly { id: string; label: string }[];
};

type Menu = { x: number; y: number; ids: string[]; view: "main" | "move"; trigger: HTMLElement | null };

export function ItemList({
  items,
  unsupported,
  onTrashUnsupported,
  selectedId,
  empty,
  search = "",
  spaceOf,
  keyOf = (i) => i.id,
  searchOf = () => search,
  draggable = false,
  actions,
  tree,
}: {
  items: readonly DecryptedItem[];
  /** Items this app can't open; `space` tells which one `onTrashUnsupported` is about. */
  unsupported: readonly (UnsupportedItem & { space: string })[];
  /** Nothing else can be done with one, so without this nobody could get rid of it (security audit 2026-12-28, thirteenth round). */
  onTrashUnsupported?: (item: { id: string; space: string }) => Promise<void> | void;
  selectedId: string | null;
  empty?: string;
  /** The list's search string, kept on item links (space and folder stay selected). */
  search?: string;
  /** With items from several spaces: the name of each item's space, shown on its row. */
  spaceOf?: (item: DecryptedItem) => string | undefined;
  /**
   * What tells the rows apart, and what `actions` and `selectedId` go by: the id, unless items of several spaces are
   * shown. A member of one team can give an item the id of one in another (security review 2026-12-23).
   */
  keyOf?: (item: DecryptedItem) => string;
  /** The search string of an item's own link, instead of `search`. */
  searchOf?: (item: DecryptedItem) => string;
  /** Rows can be dragged onto folders (one space only). Shift/Ctrl-click picks several to drag at once. */
  draggable?: boolean;
  actions?: ItemActions;
  /** Lists a folder and its subfolders as a tree; `items` holds everything in that folder and below. */
  tree?: ItemTree;
}) {
  const navigate = useNavigate();
  // Subfolder headings in the tree fold their contents away (and open them again).
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggleFolder = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const rows = listRows(items, tree, collapsed);
  // In the order shown, so a Shift-click range follows the screen.
  const sorted = rows.flatMap((r) => (r.kind === "item" ? [r.item] : []));
  const order = sorted.map(keyOf);
  const [pickedRaw, setPicked] = useState<ReadonlySet<string>>(new Set());
  // Picks that left the list (filtered out, moved away, deleted) don't count.
  const picked = new Set(order.filter((id) => pickedRaw.has(id)));
  const pickedIds = order.filter((id) => picked.has(id));
  const anchor = useRef<string | null>(null);
  const anyPicked = picked.size > 0;
  const [menu, setMenu] = useState<Menu | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!anyPicked || menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPicked(new Set());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [anyPicked, menu]);

  /**
   * Delete (Cmd+Backspace on a Mac) moves the ticked items, or else the open one, to the trash.
   * Not while typing in a field (the editor's fields delete text) or with a menu open.
   */
  const onDeleteKey = useRef<(e: KeyboardEvent) => void>(() => {});
  onDeleteKey.current = (e) => {
    const del = (e.key === "Delete" && !e.metaKey) || (e.key === "Backspace" && e.metaKey);
    if (!del || e.repeat || e.ctrlKey || e.altKey || e.shiftKey || menu || !actions || e.defaultPrevented) return;
    if (isTyping(e.target)) return;
    const ids = anyPicked ? pickedIds : selectedId && order.includes(selectedId) ? [selectedId] : [];
    if (ids.length === 0) return;
    e.preventDefault();
    void (async () => {
      await actions.onTrash(ids);
      setPicked((p) => new Set([...p].filter((id) => !ids.includes(id))));
      setNotice(`${ids.length === 1 ? "Moved to" : `Moved ${plural(ids.length, "item")} to`} the trash.`);
    })();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => onDeleteKey.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 3000);
    return () => clearTimeout(t);
  }, [notice]);

  /** Ticks one row on or off; with `range`, ticks everything from the last ticked row to this one. */
  const toggle = (id: string, range: boolean) => {
    const next = new Set(picked);
    const from = anchor.current ? order.indexOf(anchor.current) : -1;
    if (range && from >= 0) {
      const to = order.indexOf(id);
      for (const x of order.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(x);
    } else {
      if (next.has(id)) next.delete(id);
      else next.add(id);
      anchor.current = id;
    }
    setPicked(next);
  };

  /**
   * Shift, Ctrl/Cmd and middle clicks would open the item in a new tab or window. That can't open
   * this vault (one tab per vault, the key lives in this tab's memory) and lands on the unlock
   * screen. They pick rows instead: Ctrl/Cmd toggles one, Shift picks the range from the last click.
   */
  const onRowClick = (e: MouseEvent, id: string) => {
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      e.preventDefault();
      toggle(id, e.shiftKey);
      return;
    }
    anchor.current = id;
    if (pickedRaw.size > 0) setPicked(new Set());
  };

  const allPicked = order.length > 0 && picked.size === order.length;

  const menuRef = useRef(menu);
  menuRef.current = menu;
  /** Closes the menu and puts focus back where it was opened from. */
  const closeMenu = useCallback(() => {
    const trigger = menuRef.current?.trigger;
    setMenu(null);
    if (trigger?.isConnected) trigger.focus();
  }, []);

  /** Right click (or the menu key / Shift+F10) on a row: acts on the selection if the row is in it, else on that row. */
  const openMenu = (e: MouseEvent<HTMLElement>, id: string) => {
    e.preventDefault();
    let { clientX: x, clientY: y } = e;
    if (x === 0 && y === 0) {
      // From the keyboard: no pointer position, so open under the row.
      const r = e.currentTarget.getBoundingClientRect();
      x = r.left + 16;
      y = r.bottom;
    }
    const ids = picked.has(id) ? pickedIds : [id];
    setMenu({ x, y, ids, view: "main", trigger: e.currentTarget });
  };

  const copy = async (value: string, what: string) => {
    try {
      await copyWithAutoClear(value);
      setNotice(`${what} copied. The clipboard clears in 30 seconds.`);
    } catch {
      setNotice(`Can't copy the ${what.toLowerCase()}.`);
    }
  };

  /** Runs a menu choice: the menu closes first, so focus is back on the row. */
  const choose = (fn: () => unknown) => () => {
    closeMenu();
    void fn();
  };

  const menuEntries = (m: Menu): MenuEntry[] => {
    const targets = sorted.filter((i) => m.ids.includes(keyOf(i)));
    if (targets.length === 0) return [];
    const many = targets.length > 1;
    const out: MenuEntry[] = [];

    if (m.view === "move" && actions?.onMove) {
      out.push({ kind: "heading", label: `Move ${many ? plural(targets.length, "item") : `"${itemName(targets[0]!)}"`} to` });
      const here = targets.every((t) => t.folderId === targets[0]!.folderId) ? targets[0]!.folderId : undefined;
      out.push({ kind: "item", label: "No folder", disabled: here === null, onSelect: choose(() => actions.onMove!(m.ids, null)) });
      for (const f of actions.moveTargets ?? []) {
        out.push({
          kind: "item",
          label: f.label.replace(/^ +/, (s) => " ".repeat(s.length * 2)),
          disabled: here === f.id,
          onSelect: choose(() => actions.onMove!(m.ids, f.id)),
        });
      }
      out.push({ kind: "separator" }, { kind: "item", label: "‹ Back", onSelect: () => setMenu({ ...m, view: "main" }) });
      return out;
    }

    if (many) {
      out.push({ kind: "heading", label: plural(targets.length, "item") + " selected" });
    } else {
      const t = targets[0]!;
      // Only the address the row shows: another one could be a different site (security review 2026-12-23).
      const href = t.payload.urls[0] ? webHref(t.payload.urls[0].url) : null;
      out.push({ kind: "item", label: "Open", onSelect: choose(() => navigate({ pathname: itemPath(t.id), search: searchOf(t) })) });
      if (t.payload.username) out.push({ kind: "item", label: "Copy username", onSelect: choose(() => copy(t.payload.username!, "Username")) });
      if (t.payload.password) out.push({ kind: "item", label: "Copy password", onSelect: choose(() => copy(t.payload.password!, "Password")) });
      // Named by where it goes: in the row, a long user name can push the host out of view.
      if (href) out.push({ kind: "item", label: `Open ${new URL(href).host}`, onSelect: choose(() => window.open(href, "_blank", "noopener,noreferrer")) });
    }

    if (actions) {
      const allFav = targets.every((t) => t.payload.favorite);
      out.push(
        { kind: "separator" },
        {
          kind: "item",
          label: allFav ? "Remove from favourites" : "Add to favourites",
          onSelect: choose(() => actions.onFavorite(m.ids, !allFav)),
        },
      );
      if (actions.onMove) out.push({ kind: "item", label: "Move to folder…", onSelect: () => setMenu({ ...m, view: "move" }) });
      out.push(
        { kind: "separator" },
        {
          kind: "item",
          label: many ? `Move ${plural(targets.length, "item")} to trash` : "Move to trash",
          danger: true,
          onSelect: choose(async () => {
            await actions.onTrash(m.ids);
            setPicked((p) => new Set([...p].filter((id) => !m.ids.includes(id))));
          }),
        },
      );
    }
    if (many) out.push({ kind: "separator" }, { kind: "item", label: "Clear selection", onSelect: choose(() => setPicked(new Set())) });
    return out;
  };

  if (items.length === 0 && unsupported.length === 0) {
    return <p className="empty">{empty ?? "No items here yet."}</p>;
  }
  return (
    <>
      {sorted.length > 0 && (
        <div className={`pick-bar ${anyPicked ? "active" : ""}`}>
          <label className="pick-all">
            <input
              type="checkbox"
              checked={allPicked}
              ref={(el) => {
                if (el) el.indeterminate = anyPicked && !allPicked;
              }}
              onChange={() => setPicked(allPicked ? new Set() : new Set(order))}
            />
            <span className={anyPicked ? "sr-only" : undefined}>Select all</span>
          </label>
          {anyPicked && (
            <>
              <span role="status" className="pick-count">
                {picked.size} selected{draggable ? ", drag onto a folder to move" : ""}
              </span>
              {actions && (
                <button
                  type="button"
                  className="btn btn-small btn-quiet"
                  aria-haspopup="menu"
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setMenu({ x: r.left, y: r.bottom, ids: pickedIds, view: "main", trigger: e.currentTarget });
                  }}
                >
                  Actions
                </button>
              )}
              <button type="button" className="btn btn-small btn-quiet" onClick={() => setPicked(new Set())}>
                Clear
              </button>
            </>
          )}
        </div>
      )}
      <ul className="item-list">
        {rows.map((r) => {
          if (r.kind === "folder") {
            const f = r.folder;
            return (
              <li key={`folder-${f.id}`} className="item-folder" style={depthStyle(r.depth)}>
                <button
                  type="button"
                  className="item-folder-head"
                  aria-expanded={!r.collapsed}
                  onClick={() => toggleFolder(f.id)}
                >
                  <span className="item-folder-caret" aria-hidden="true">
                    {r.collapsed ? "▸" : "▾"}
                  </span>
                  <span className="item-folder-name">{drawn(f.name)}</span>{" "}
                  <span className="count">{r.count}</span>
                </button>
              </li>
            );
          }
          const i = r.item;
          const key = keyOf(i);
          return (
          <li
            key={key}
            className={[key === selectedId ? "selected" : "", picked.has(key) ? "picked" : ""].filter(Boolean).join(" ")}
            style={depthStyle(r.depth)}
          >
            <input
              type="checkbox"
              className="item-check"
              aria-label={`Select ${itemName(i)}`}
              checked={picked.has(key)}
              onClick={(e) => toggle(key, e.shiftKey)}
              onChange={() => {
                // Handled in onClick, which knows about Shift.
              }}
            />
            <Link
              to={{ pathname: itemPath(i.id), search: searchOf(i) }}
              className="item-row"
              aria-current={key === selectedId ? "page" : undefined}
              data-picked={picked.has(key) ? "true" : undefined}
              onClick={(e) => onRowClick(e, key)}
              onAuxClick={(e) => e.preventDefault()}
              onContextMenu={(e) => openMenu(e, key)}
              draggable={draggable}
              onDragStart={(e) => {
                if (!draggable) {
                  e.preventDefault();
                  return;
                }
                const ids = picked.has(key) ? pickedIds : [key];
                startDrag(e, { kind: "items", ids });
              }}
              onDragEnd={endDrag}
            >
              <span className="item-mark" aria-hidden="true">
                {(i.payload.name.trim()[0] ?? "?").toUpperCase()}
              </span>
              <span className="item-text">
                <span className="item-name">
                  {itemName(i)}
                  {i.payload.favorite && (
                    <span className="fav" role="img" aria-label="Favourite">
                      ★
                    </span>
                  )}
                </span>
                <span className="item-sub">{subtitle(i)}</span>
              </span>
              {spaceOf && <span className="badge badge-space">{spaceOf(i) ?? ""}</span>}
              {i.payload.totp && <span className="tag">2FA</span>}
            </Link>
            {(i.conflictOf || i.localOnly) && (
              <span className="badges">
                {i.conflictOf && (
                  <Link className="badge badge-warn" to={{ pathname: itemPath(i.conflictOf), search: searchOf(i) }} title="Open the original item">
                    Conflict
                  </Link>
                )}
                {i.localOnly && <span className="badge badge-danger">Not synced</span>}
              </span>
            )}
          </li>
          );
        })}
        {unsupported.map((u) => (
          <li key={`${u.space}/${u.id}`} className="unsupported">
            <div className="item-row" aria-disabled="true">
              <span className="item-mark" aria-hidden="true">
                !
              </span>
              <span className="item-text">
                <span className="item-name">
                  {u.reason === "unsupported_payload"
                    ? "Created by a newer version — update the app"
                    : "Can't be decrypted on this device"}
                </span>
                <span className="item-sub">Read-only. It stays in your vault unchanged.</span>
              </span>
            </div>
            {onTrashUnsupported && (
              <button type="button" className="btn btn-small" onClick={() => void onTrashUnsupported(u)}>
                Move to trash
              </button>
            )}
          </li>
        ))}
      </ul>
      {notice && (
        <p className="list-notice" aria-live="polite">
          {notice}
        </p>
      )}
      {menu && (
        <ContextMenu
          key={menu.view}
          x={menu.x}
          y={menu.y}
          label={menu.ids.length > 1 ? "Selected items" : "Item"}
          entries={menuEntries(menu)}
          onClose={closeMenu}
        />
      )}
    </>
  );
}
