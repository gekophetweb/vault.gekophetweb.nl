import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Link } from "react-router-dom";
import type { DecryptedItem, UnsupportedItem } from "@vault/vault-client";
import { urlHost } from "@vault/vault-client";
import { endDrag, startDrag } from "./dnd";

/** Favourites first, then by name (case-insensitive), then newest first. */
export function sortItems(items: readonly DecryptedItem[]): DecryptedItem[] {
  return [...items].sort((a, b) => {
    if (a.payload.favorite !== b.payload.favorite) return a.payload.favorite ? -1 : 1;
    const n = a.payload.name.localeCompare(b.payload.name, undefined, { sensitivity: "base" });
    return n !== 0 ? n : b.updatedAt.localeCompare(a.updatedAt);
  });
}

export const itemPath = (id: string) => `/vault/item/${id}`;

function subtitle(i: DecryptedItem): string {
  const host = i.payload.urls[0] ? urlHost(i.payload.urls[0].url) : "";
  return [i.payload.username, host].filter(Boolean).join(", ");
}

export function ItemList({
  items,
  unsupported,
  selectedId,
  empty,
  search = "",
  spaceOf,
  draggable = false,
}: {
  items: readonly DecryptedItem[];
  unsupported: readonly UnsupportedItem[];
  selectedId: string | null;
  empty?: string;
  /** The list's search string, kept on item links (space and folder stay selected). */
  search?: string;
  /** With items from several spaces: the name of each item's space, shown on its row. */
  spaceOf?: (itemId: string) => string | undefined;
  /** Rows can be dragged onto folders (one space only). Shift/Ctrl-click picks several to drag at once. */
  draggable?: boolean;
}) {
  const sorted = sortItems(items);
  const order = sorted.map((i) => i.id);
  const [pickedRaw, setPicked] = useState<ReadonlySet<string>>(new Set());
  // Picks that left the list (filtered out, moved away, deleted) don't count.
  const picked = new Set(order.filter((id) => pickedRaw.has(id)));
  const anchor = useRef<string | null>(null);
  const anyPicked = picked.size > 0;
  useEffect(() => {
    if (!anyPicked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPicked(new Set());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [anyPicked]);

  /**
   * Shift, Ctrl/Cmd and middle clicks would open the item in a new tab or window. That can't open
   * this vault (one tab per vault, the key lives in this tab's memory) and lands on the unlock
   * screen. They pick rows instead: Ctrl/Cmd toggles one, Shift picks the range from the last click.
   */
  const onRowClick = (e: MouseEvent, id: string) => {
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const next = new Set(picked);
      const from = anchor.current ? order.indexOf(anchor.current) : -1;
      if (e.shiftKey && from >= 0) {
        const to = order.indexOf(id);
        for (const x of order.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(x);
      } else {
        if (next.has(id)) next.delete(id);
        else next.add(id);
        anchor.current = id;
      }
      setPicked(next);
      return;
    }
    anchor.current = id;
    if (pickedRaw.size > 0) setPicked(new Set());
  };

  if (items.length === 0 && unsupported.length === 0) {
    return <p className="empty">{empty ?? "No items here yet."}</p>;
  }
  return (
    <>
      {anyPicked && (
        <div className="pick-bar" role="status">
          <span>
            {picked.size} selected{draggable ? ", drag onto a folder to move" : ""}
          </span>
          <button type="button" className="btn btn-small btn-quiet" onClick={() => setPicked(new Set())}>
            Clear
          </button>
        </div>
      )}
      <ul className="item-list">
        {sorted.map((i) => (
          <li
            key={i.id}
            className={[i.id === selectedId ? "selected" : "", picked.has(i.id) ? "picked" : ""].filter(Boolean).join(" ")}
          >
            <Link
              to={{ pathname: itemPath(i.id), search }}
              className="item-row"
              aria-current={i.id === selectedId ? "page" : undefined}
              data-picked={picked.has(i.id) ? "true" : undefined}
              onClick={(e) => onRowClick(e, i.id)}
              onAuxClick={(e) => e.preventDefault()}
              draggable={draggable}
              onDragStart={(e) => {
                if (!draggable) {
                  e.preventDefault();
                  return;
                }
                const ids = picked.has(i.id) ? order.filter((x) => picked.has(x)) : [i.id];
                startDrag(e, { kind: "items", ids });
              }}
              onDragEnd={endDrag}
            >
              <span className="item-mark" aria-hidden="true">
                {(i.payload.name.trim()[0] ?? "?").toUpperCase()}
              </span>
              <span className="item-text">
                <span className="item-name">
                  {i.payload.name || "Untitled"}
                  {i.payload.favorite && (
                    <span className="fav" role="img" aria-label="Favourite">
                      ★
                    </span>
                  )}
                </span>
                <span className="item-sub">{subtitle(i)}</span>
              </span>
              {spaceOf && <span className="badge badge-space">{spaceOf(i.id) ?? ""}</span>}
              {i.payload.totp && <span className="tag">2FA</span>}
            </Link>
            {(i.conflictOf || i.localOnly) && (
              <span className="badges">
                {i.conflictOf && (
                  <Link className="badge badge-warn" to={itemPath(i.conflictOf)} title="Open the original item">
                    Conflict
                  </Link>
                )}
                {i.localOnly && <span className="badge badge-danger">Not synced</span>}
              </span>
            )}
          </li>
        ))}
        {unsupported.map((u) => (
          <li key={u.id} className="unsupported">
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
          </li>
        ))}
      </ul>
    </>
  );
}
