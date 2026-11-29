import { Link } from "react-router-dom";
import type { DecryptedItem, UnsupportedItem } from "@vault/vault-client";
import { urlHost } from "@vault/vault-client";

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
}: {
  items: readonly DecryptedItem[];
  unsupported: readonly UnsupportedItem[];
  selectedId: string | null;
  empty?: string;
  /** The list's search string, kept on item links (space and folder stay selected). */
  search?: string;
  /** With items from several spaces: the name of each item's space, shown on its row. */
  spaceOf?: (itemId: string) => string | undefined;
}) {
  if (items.length === 0 && unsupported.length === 0) {
    return <p className="empty">{empty ?? "No items here yet."}</p>;
  }
  return (
    <ul className="item-list">
      {sortItems(items).map((i) => (
        <li key={i.id} className={i.id === selectedId ? "selected" : ""}>
          <Link
            to={{ pathname: itemPath(i.id), search }}
            className="item-row"
            aria-current={i.id === selectedId ? "page" : undefined}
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
  );
}
