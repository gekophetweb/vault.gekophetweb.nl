import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useMatch, useNavigate, useSearchParams } from "react-router-dom";
import { filterItems, type DecryptedItem, type Vault } from "@vault/vault-client";
import { Brand } from "../components/AuthShell";
import { FolderTree } from "../components/FolderTree";
import { ItemList } from "../components/ItemList";
import { StatusPill } from "../components/StatusPill";
import { describeError } from "../errors";
import { AUTO_LOCK_EVENT, createIdleLock, getAutoLockMinutes } from "../session";
import { useSession, useVaultView } from "../session-context";
import { confirmLogout } from "./shared";

function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return online;
}

function RejectedPanel({ vault, items, onClose }: { vault: Vault; items: readonly DecryptedItem[]; onClose: () => void }) {
  const session = useSession();
  const [error, setError] = useState<string | null>(null);
  const rejected = vault.rejected();
  const nameOf = (id: string) =>
    items.find((i) => i.id === id)?.payload.name ?? vault.folders().find((f) => f.id === id)?.name ?? "An item";
  const resave = async (id: string, op: string) => {
    try {
      if (op === "putItem") {
        const it = items.find((i) => i.id === id);
        if (it) await vault.saveItem(id, it.payload, it.folderId);
      } else if (op === "putFolder") {
        const f = vault.folders().find((x) => x.id === id);
        if (f) await vault.saveFolder(id, f.name, f.parentId);
      }
      session.noteWrite();
    } catch (e) {
      setError(describeError(e));
    }
  };
  useEffect(() => {
    if (rejected.length === 0) onClose();
  }, [rejected.length, onClose]);
  return (
    <div className="panel" role="dialog" aria-modal="false" aria-labelledby="rejected-title">
      <div className="panel-head">
        <h2 id="rejected-title">Changes the server refused</h2>
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          Close
        </button>
      </div>
      <p className="hint">These are kept on this device only. Save them again after fixing the problem, or discard them.</p>
      <ul className="rejected-list">
        {rejected.map((r) => (
          <li key={`${r.id}-${r.at}`}>
            <div>
              <strong>{nameOf(r.id)}</strong>
              <span className="hint">{r.message}</span>
            </div>
            <div className="actions actions-tight">
              {(r.op === "putItem" || r.op === "putFolder") && (
                <button type="button" className="btn btn-small" onClick={() => resave(r.id, r.op)}>
                  Re-save
                </button>
              )}
              <button
                type="button"
                className="btn btn-small btn-quiet danger"
                onClick={() => vault.discardRejected(r.id).catch((e: unknown) => setError(describeError(e)))}
              >
                Discard
              </button>
            </div>
          </li>
        ))}
      </ul>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

/** The signed-in shell: header, folders, item list and the detail pane (Outlet). */
export function VaultLayout() {
  const session = useSession();
  const view = useVaultView();
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  // The search text stays in memory: a URL would put it in history (and in screen shares).
  const [q, setQ] = useState("");
  const online = useOnline();
  const [showRejected, setShowRejected] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (params.get("rejected") === "1") setShowRejected(true);
  }, [params]);
  const itemMatch = useMatch("/vault/item/:id");
  const newMatch = useMatch("/vault/new");
  const trashMatch = useMatch("/vault/trash");
  const settingsMatch = useMatch("/vault/settings");
  const importMatch = useMatch("/vault/import");
  const exportMatch = useMatch("/vault/export");

  // Auto-lock after the idle timeout (setting in localStorage; 0 = never).
  const [lockMinutes, setLockMinutes] = useState(() => getAutoLockMinutes(localStorage));
  useEffect(() => {
    const changed = () => setLockMinutes(getAutoLockMinutes(localStorage));
    window.addEventListener(AUTO_LOCK_EVENT, changed);
    return () => window.removeEventListener(AUTO_LOCK_EVENT, changed);
  }, []);
  useEffect(
    () => createIdleLock({ timeoutMs: lockMinutes * 60_000, onIdle: () => session.lock(), target: document }),
    [session, lockMinutes],
  );

  if (!view) return null;
  const { vault } = view;
  const folder = params.get("folder") ?? "all";

  const matching = filterItems(view.items, q).filter((i) =>
    folder === "all" ? true : folder === "fav" ? i.payload.favorite : i.folderId === folder,
  );
  const detailOpen = !!itemMatch || !!newMatch;
  const wide = !!trashMatch || !!settingsMatch || !!importMatch || !!exportMatch;
  const folderName = view.folders.find((f) => f.id === folder)?.name;
  const heading = folder === "all" ? "All items" : folder === "fav" ? "Favourites" : (folderName ?? "Folder");
  const listSearch = location.search;

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      session.noteWrite();
    } catch (e) {
      setToast(describeError(e));
    }
  };

  const selectFolder = (id: string) => {
    const next = new URLSearchParams(params);
    if (id === "all") next.delete("folder");
    else next.set("folder", id);
    navigate({ pathname: "/vault", search: next.toString() ? `?${next}` : "" });
  };

  return (
    <div className={`app ${detailOpen ? "detail-open" : ""} ${wide ? "wide" : ""}`}>
      <header className="topbar">
        <Link to="/vault" className="topbar-brand" aria-label="Vault home">
          <Brand />
        </Link>
        <div className="search">
          <label htmlFor="search" className="sr-only">
            Search the vault
          </label>
          <input
            id="search"
            type="search"
            placeholder="Search names, usernames, websites"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              if (wide) navigate("/vault");
            }}
          />
        </div>
        <StatusPill status={view.status} online={online} onOpenRejected={() => setShowRejected(true)} />
        <button type="button" className="btn btn-quiet" onClick={() => session.lock()}>
          Lock
        </button>
        <button
          type="button"
          className="btn btn-quiet hide-narrow"
          onClick={async () => {
            if (await session.logout(confirmLogout)) navigate("/login", { replace: true });
          }}
        >
          Sign out
        </button>
      </header>

      <aside className="sidebar">
        <nav aria-label="Views">
          <ul className="views">
            <li>
              <button type="button" aria-current={!wide && folder === "all" ? "true" : undefined} onClick={() => selectFolder("all")}>
                All items <span className="count">{view.items.filter((i) => i.deletedAt === null).length}</span>
              </button>
            </li>
            <li>
              <button type="button" aria-current={!wide && folder === "fav" ? "true" : undefined} onClick={() => selectFolder("fav")}>
                Favourites
              </button>
            </li>
          </ul>
        </nav>
        <FolderTree
          folders={view.folders}
          selected={wide ? null : folder}
          onSelect={selectFolder}
          onCreate={(name, parentId) => run(() => vault.saveFolder(null, name, parentId))}
          onRename={(id, name) =>
            run(() => vault.saveFolder(id, name, view.folders.find((f) => f.id === id)?.parentId ?? null))
          }
          onDelete={(id) =>
            run(async () => {
              await vault.deleteFolder(id);
              if (folder === id) selectFolder("all");
            })
          }
        />
        <ul className="views views-bottom">
          <li>
            <NavLink to="/vault/trash">Trash</NavLink>
          </li>
          <li>
            <NavLink to="/vault/import">Import</NavLink>
          </li>
          <li>
            <NavLink to="/vault/export">Export</NavLink>
          </li>
          <li>
            <NavLink to="/vault/settings">Settings</NavLink>
          </li>
        </ul>
      </aside>

      {wide ? (
        <main className="main-wide">
          <Outlet />
        </main>
      ) : (
        <>
          <main className="list-pane" aria-label={heading}>
            <div className="list-head">
              <h1>{heading}</h1>
              <Link className="btn btn-primary" to={{ pathname: "/vault/new", search: listSearch }}>
                New item
              </Link>
            </div>
            <ItemList
              items={matching}
              unsupported={folder === "all" && !q ? view.unsupported : []}
              selectedId={itemMatch?.params.id ?? null}
              empty={q ? `Nothing matches "${q}".` : folder === "all" ? "Your vault is empty. Add your first login with New item." : "No items in this view."}
            />
          </main>
          <div className="detail-pane">
            {detailOpen ? <Outlet /> : <p className="detail-empty">Select an item to see its details.</p>}
          </div>
        </>
      )}

      {showRejected && <RejectedPanel vault={vault} items={view.items} onClose={() => setShowRejected(false)} />}
      {toast && (
        <div className="toast" role="alert">
          {toast}
          <button type="button" className="btn btn-small btn-quiet" onClick={() => setToast(null)}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
