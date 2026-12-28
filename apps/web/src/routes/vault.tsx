import { useEffect, useState, type CSSProperties, type DragEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useOperator } from "../account";
import { Link, NavLink, Outlet, useLocation, useMatch, useNavigate, useSearchParams } from "react-router-dom";
import { CLOSED_TEAM_NAME, discardQuestion, filterItems, teamWarnings, type DecryptedItem, type RefusedChange, type Vault } from "@vault/vault-client";
import { Brand } from "../components/AuthShell";
import { useDeviceUnvouched } from "../components/DeviceVouch";
import { FolderTree, buildTree, findFolder, folderOptions, subtreeIds } from "../components/FolderTree";
import { currentDrag, endDrag } from "../components/dnd";
import { ItemList, type ItemActions } from "../components/ItemList";
import { SidebarResizer, useSidebarWidth } from "../components/SidebarResizer";
import { SpaceSwitcher } from "../components/SpaceSwitcher";
import { StatusPill, overallStatus } from "../components/StatusPill";
import { describeError, describeSpaceError } from "../errors";
import { ALL_SPACES, ITEM_SPACE, PERSONAL, spaceSearch, useAccount, useSession, useSpaceParam, useSpaces, type SpaceView } from "../session-context";
import { confirmLogout } from "./shared";
import { APP_VERSION } from "../version";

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

/**
 * Shift/Ctrl/Cmd/middle clicks on in-app links open a new tab or window. A new tab can't open the
 * vault (the account key lives only in this tab's memory, and one tab writes a vault at a time),
 * so it lands on the unlock screen, which looks like being signed out. Keep those clicks in this tab.
 */
function useKeepLinksInTab(): void {
  useEffect(() => {
    const guard = (e: MouseEvent) => {
      const newTab = e.button === 1 || (e.button === 0 && (e.shiftKey || e.ctrlKey || e.metaKey));
      if (!newTab || !(e.target instanceof Element)) return;
      const a = e.target.closest("a[href]");
      if (!(a instanceof HTMLAnchorElement) || a.origin !== window.location.origin) return;
      e.preventDefault();
    };
    document.addEventListener("click", guard, true);
    document.addEventListener("auxclick", guard, true);
    return () => {
      document.removeEventListener("click", guard, true);
      document.removeEventListener("auxclick", guard, true);
    };
  }, []);
}

/** What the server refused, of every vault and team: the pill that opens it counts them all. */
function RejectedPanel({ spaces, onClose }: { spaces: readonly SpaceView[]; onClose: () => void }) {
  const session = useSession();
  const [error, setError] = useState<string | null>(null);
  const rejected = spaces.flatMap((s) => (s.status.rejected > 0 ? s.vault.refused().map((r) => ({ ...r, space: s })) : []));
  const nameOf = (r: RefusedChange) => (r.name === null ? `${r.kind === "folder" ? "A folder" : "An item"} that can't be opened` : r.name || "Untitled");
  const saveAgain = async (vault: Vault, id: string) => {
    try {
      await vault.saveRefused(id);
      session.noteWrite();
    } catch (e) {
      setError(describeError(e));
    }
  };
  const discard = (vault: Vault, r: RefusedChange) => {
    if (!window.confirm(discardQuestion(r))) return;
    vault.discardRejected(r.id).catch((e: unknown) => setError(describeError(e)));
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
          <li key={`${r.space.id}:${r.id}`}>
            <div>
              <strong>{nameOf(r)}</strong>
              <span className="hint">
                {r.space.team && `${r.space.label}. `}
                {r.trashed && "In the trash. "}
                {r.message}
              </span>
            </div>
            <div className="actions actions-tight">
              {r.canSave && (
                <button type="button" className="btn btn-small" onClick={() => void saveAgain(r.space.vault, r.id)}>
                  Save again
                </button>
              )}
              <button
                type="button"
                className="btn btn-small btn-quiet danger"
                onClick={() => discard(r.space.vault, r)}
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

/**
 * The signed-in shell: header, space switcher, folders, item list and the detail pane (Outlet).
 * `?space=` picks the space (personal by default, a team id, or `all` for every space at once).
 */
export function VaultLayout() {
  const session = useSession();
  const account = useAccount();
  const deviceUnvouched = useDeviceUnvouched(account);
  const spaces = useSpaces();
  const navigate = useNavigate();
  const location = useLocation();
  const [urlParams] = useSearchParams();
  const spaceParam = useSpaceParam();
  // The search text stays in memory: a URL would put it in history (and in screen shares).
  const [q, setQ] = useState("");
  const online = useOnline();
  const [showRejected, setShowRejected] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  /** The view under dragged items ("all" or "none"), for its highlight. */
  const [viewOver, setViewOver] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  /** Narrow screens: the sidebar is a drawer behind the Menu button, closed again on every navigation. */
  const [navOpen, setNavOpen] = useState(false);
  useKeepLinksInTab();
  // The key changes on every navigation, also to the page already shown (tapping the current view).
  useEffect(() => setNavOpen(false), [location.key]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNavOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navOpen]);
  useEffect(() => {
    if (urlParams.get("rejected") === "1") setShowRejected(true);
  }, [urlParams]);
  const itemMatch = useMatch("/vault/item/:id");
  const newMatch = useMatch("/vault/new");
  const trashMatch = useMatch("/vault/trash");
  const settingsMatch = useMatch("/vault/settings");
  const importMatch = useMatch("/vault/import");
  const exportMatch = useMatch("/vault/export");
  const teamsMatch = useMatch("/teams");
  const feedbackOpen =
    location.pathname === "/feedback" ||
    location.pathname.startsWith("/feedback/") ||
    location.pathname.startsWith("/admin/feedback");
  const { isOperator } = useOperator();
  const adminUnread = useQuery({
    queryKey: ["feedback", "admin-unread"],
    queryFn: () => session.api.adminFeedbackUnreadCount(),
    enabled: isOperator,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const adminUnreadCount = isOperator ? (adminUnread.data?.count ?? 0) : 0;
  const unread = useQuery({
    queryKey: ["feedback", "unread"],
    queryFn: () => session.api.feedbackUnreadCount(),
    refetchOnWindowFocus: true,
    retry: false,
  });
  const unreadCount = unread.data?.count ?? 0;
  const teamSettingsMatch = useMatch("/teams/:id/settings");
  const vaultSettingsMatch = useMatch("/vaults/:id/settings");

  if (!spaces) return null;
  const all = spaceParam === ALL_SPACES;
  // A team that is gone (left, removed) falls back to the personal vault.
  const named = all ? null : spaces.find((s) => s.id === spaceParam);
  const space = named || spaces[0]!;
  // Links from here must then not name it: an item is only looked up in the space its link names (security review
  // 2026-12-23), so every item of My vault would read "Item not found".
  const params = new URLSearchParams(urlParams);
  if (named === undefined) {
    params.delete("space");
    params.delete("folder");
  }
  const vault = space.vault;
  const shown = all ? spaces : [space];
  const items = shown.flatMap((s) => s.items);
  // By the item itself: two spaces can hold the same id (security review 2026-12-23).
  const spaceOfItem = new Map(shown.flatMap((s) => s.items.map((i) => [i, s] as const)));
  const keyOf = (i: DecryptedItem) => (all ? `${spaceOfItem.get(i)?.id ?? ""}:${i.id}` : i.id);
  const rawFolder = params.get("folder");
  // Folders belong to one space: across all spaces only the views that aren't a folder apply.
  const folder = all ? (rawFolder === "fav" || rawFolder === "none" ? rawFolder : "all") : (rawFolder ?? "all");
  // "No folder": items outside any folder, or in a folder that is gone.
  const liveFolders = new Set(shown.flatMap((s) => s.folders.filter((f) => f.deletedAt === null).map((f) => f.id)));
  const unfiled = (i: DecryptedItem) => i.folderId === null || !liveFolders.has(i.folderId);
  const unfiledCount = items.filter((i) => i.deletedAt === null && unfiled(i)).length;

  // A folder shows its subfolders' items too, as a tree under their folders.
  const folderNode = all ? undefined : findFolder(buildTree(space.folders), folder);
  const inFolder = new Set(folderNode ? subtreeIds(folderNode) : [folder]);
  const matching = filterItems(items, q).filter((i) =>
    folder === "all"
      ? true
      : folder === "fav"
        ? i.payload.favorite
        : folder === "none"
          ? unfiled(i)
          : i.folderId !== null && inFolder.has(i.folderId),
  );
  const detailOpen = !!itemMatch || !!newMatch;
  const wide = !!trashMatch || !!settingsMatch || !!importMatch || !!exportMatch || !!teamsMatch || !!teamSettingsMatch || !!vaultSettingsMatch || feedbackOpen;
  const folderName = space.folders.find((f) => f.id === folder)?.name;
  const allHeading = all || space.id === PERSONAL ? "All items" : space.label;
  const heading =
    folder === "all"
      ? allHeading
      : folder === "fav"
        ? "Favourites"
        : folder === "none"
          ? "No folder"
          : (folderName ?? "Folder");
  const listParams = new URLSearchParams(params);
  listParams.delete(ITEM_SPACE);
  const listSearch = listParams.size > 0 ? `?${listParams}` : "";
  /** An item's page names the space it is in. */
  const searchOf = (i: DecryptedItem) => {
    const s = spaceOfItem.get(i);
    if (!all || !s) return listSearch;
    const next = new URLSearchParams(listParams);
    next.set(ITEM_SPACE, s.id);
    return `?${next}`;
  };
  const openId = itemMatch?.params.id;
  const openIn = params.get(ITEM_SPACE);
  const openItem = openId ? (items.find((i) => i.id === openId && spaceOfItem.get(i)?.id === openIn) ?? items.find((i) => i.id === openId)) : undefined;
  const openKey = openItem ? keyOf(openItem) : (openId ?? null);
  // Pages of one space (trash, import, export) follow the current space; "All items" means personal.
  const pageSearch = spaceSearch(all ? PERSONAL : space.id);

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

  /** Items dragged onto a folder (null: out of any folder). Items already there are left alone. */
  const moveItems = (ids: string[], folderId: string | null) =>
    run(async () => {
      for (const id of ids) {
        const it = space.items.find((i) => i.id === id);
        if (it && it.folderId !== folderId) await vault.saveItem(id, it.payload, folderId);
      }
    });

  /** The item of a row (`keyOf`) and the space it lives in (several spaces are shown under "All spaces"). */
  const locate = (key: string) => {
    for (const [it, s] of spaceOfItem) if (keyOf(it) === key) return { s, it };
    return null;
  };

  const itemActions: ItemActions = {
    onFavorite: (ids, favorite) =>
      run(async () => {
        for (const key of ids) {
          const at = locate(key);
          if (at && at.it.payload.favorite !== favorite) {
            await at.s.vault.saveItem(at.it.id, { ...at.it.payload, favorite }, at.it.folderId);
          }
        }
      }),
    onTrash: (ids) =>
      run(async () => {
        for (const key of ids) {
          const at = locate(key);
          await at?.s.vault.deleteItem(at.it.id);
        }
        if (openKey && ids.includes(openKey)) navigate({ pathname: "/vault", search: listSearch });
      }),
    // Folders belong to one space, so moving needs one space in view.
    ...(all ? {} : { onMove: moveItems, moveTargets: folderOptions(space.folders) }),
  };

  const moveFolders = (ids: string[], parentId: string | null) =>
    run(async () => {
      for (const id of ids) {
        const f = space.folders.find((x) => x.id === id);
        if (f && f.parentId !== parentId) await vault.saveFolder(id, f.name, parentId);
      }
    });

  /** Drop handlers for a view that takes dropped items out of their folder ("All items", "No folder"). */
  const unfileZone = (view: string) => ({
    className: viewOver === view ? "drop-over" : undefined,
    onDragOver: (e: DragEvent) => {
      if (all || currentDrag(e)?.kind !== "items") return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setViewOver(view);
    },
    onDragLeave: () => setViewOver(null),
    onDrop: (e: DragEvent) => {
      const drag = currentDrag(e);
      setViewOver(null);
      endDrag();
      if (all || drag?.kind !== "items") return;
      e.preventDefault();
      void moveItems(drag.ids, null);
    },
  });

  /**
   * Teams this device must approve: added without an invite accepted here, listing us again after we left, or
   * whose key doesn't match the anchor (reviewed, and reset, on the Teams page).
   */
  const needOk = new Set([
    ...(account?.teams().filter((t) => t.unverified).map((t) => t.id) ?? []),
    ...(account?.rejoinedTeams() ?? []),
    ...(account?.mismatchedTeams() ?? []),
  ]).size;

  /**
   * What the spaces shown say about the key this device holds for them (someone else may read what is saved there):
   * said here, where items are read and saved, not only on the Teams page (security review 2026-12-22, fourth round).
   */
  const keyWarnings = shown.flatMap((s) => (s.team ? teamWarnings(s.team).map((message, n) => ({ id: `${s.id}:${n}`, name: s.label, error: { code: "team", message, at: "" } })) : []));
  /**
   * What any vault says about the copies the server sent (an older one came back): for all of them, whatever is shown,
   * and apart from sync errors, which a server could cause to hide it (security review 2026-12-23).
   */
  const copyWarnings = spaces.flatMap((s) => (s.status.warning ? [{ id: `${s.id}:copy`, name: s.label, error: s.status.warning }] : []));
  /** What is wrong with the list of the user's teams, said whatever the sync pill shows. */
  const listError = account?.spaceListError() ?? null;
  const listWarnings = listError && listError.code !== "network" ? [{ id: "list", name: "Your teams", error: listError }] : [];
  const closedWarnings = (account?.closedWarnings() ?? []).map((t) => ({ id: `closed:${t.id}`, name: CLOSED_TEAM_NAME, error: { code: "team", message: t.message, at: "" } }));
  const goneNotice = named === undefined && (
    <p key="gone" className="notice notice-warn" role="status">
      The team or vault in this link isn&apos;t available on this device. You&apos;re looking at My vault.
    </p>
  );
  const warnings = [...listWarnings, ...closedWarnings, ...keyWarnings, ...copyWarnings].map((x) => (
    <p key={x.id} className="notice notice-warn" role="alert">
      <strong>{x.name}:</strong> {x.error.message}
    </p>
  ));
  // Those two pages say it themselves.
  if (account?.signKeyNotOurs() && !settingsMatch && !teamsMatch) {
    warnings.unshift(
      <p key="sign-key" className="notice notice-warn" role="alert">
        The signing key on your account isn&apos;t yours. Someone may have had access to one of your devices. Don&apos;t save
        anything in a team before you replace the key under <Link to="/vault/settings">Settings</Link>, in the Security block.
      </p>,
    );
  }
  const notices = goneNotice ? [goneNotice, ...warnings] : warnings;

  const createVault = async (name: string) => {
    try {
      const id = await account!.createVault(name);
      session.noteWrite();
      navigate({ pathname: "/vault", search: spaceSearch(id) });
    } catch (e) {
      setToast(describeSpaceError(e));
      throw e;
    }
  };

  const selectSpace = (id: string) => {
    // Folders belong to one space: the filter starts over.
    navigate({ pathname: "/vault", search: id === PERSONAL ? "" : `?space=${encodeURIComponent(id)}` });
  };

  return (
    <div
      className={`app ${detailOpen ? "detail-open" : ""} ${wide ? "wide" : ""}`}
      style={{ "--sidebar-w": `${sidebarWidth}px` } as CSSProperties}
    >
      <header className="topbar">
        <button
          type="button"
          className="btn btn-quiet nav-toggle"
          aria-expanded={navOpen}
          aria-controls="sidebar"
          onClick={() => setNavOpen((o) => !o)}
        >
          Menu
        </button>
        <Link to="/vault" className="topbar-brand" aria-label="Vault home">
          <Brand />
        </Link>
        <span className="topbar-version" title="Version">
          {APP_VERSION}
        </span>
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
              if (wide) navigate({ pathname: "/vault", search: pageSearch });
            }}
          />
        </div>
        <StatusPill status={overallStatus(spaces, space.id)} listError={listError ?? keyWarnings[0]?.error ?? null} warning={copyWarnings[0]?.error ?? null} online={online} onOpenRejected={() => setShowRejected(true)} />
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

      {navOpen && <div className="nav-backdrop" aria-hidden="true" onClick={() => setNavOpen(false)} />}
      <aside id="sidebar" className={`sidebar ${navOpen ? "open" : ""}`}>
        <SpaceSwitcher spaces={spaces} current={all ? ALL_SPACES : space.id} onSelect={selectSpace} onCreate={createVault} />
        {deviceUnvouched && (
          <div className="notice notice-warn" role="status">
            This device waits to be confirmed by another of your devices{" "}
            <button type="button" className="btn btn-small" onClick={() => navigate("/teams")}>
              Review
            </button>
          </div>
        )}
        {needOk > 0 && (
          <div className="notice notice-warn" role="status">
            {needOk === 1 ? "1 team needs" : `${needOk} teams need`} your OK on this device{" "}
            <button type="button" className="btn btn-small" onClick={() => navigate("/teams")}>
              Review
            </button>
          </div>
        )}
        <nav aria-label="Views">
          <ul className="views">
            <li>
              <button
                type="button"
                aria-current={!wide && folder === "all" ? "true" : undefined}
                onClick={() => selectFolder("all")}
                // Items dropped here leave their folder.
                {...unfileZone("all")}
              >
                {allHeading} <span className="count">{items.filter((i) => i.deletedAt === null).length}</span>
              </button>
            </li>
            <li>
              <button type="button" aria-current={!wide && folder === "fav" ? "true" : undefined} onClick={() => selectFolder("fav")}>
                Favourites
              </button>
            </li>
            <li>
              <button
                type="button"
                aria-current={!wide && folder === "none" ? "true" : undefined}
                onClick={() => selectFolder("none")}
                {...unfileZone("none")}
              >
                No folder <span className="count">{unfiledCount}</span>
              </button>
            </li>
          </ul>
        </nav>
        {!all && (
          <FolderTree
            folders={space.folders}
            selected={wide ? null : folder}
            onSelect={selectFolder}
            onCreate={(name, parentId) => run(() => vault.saveFolder(null, name, parentId))}
            onRename={(id, name) =>
              run(() => vault.saveFolder(id, name, space.folders.find((f) => f.id === id)?.parentId ?? null))
            }
            onMoveItems={moveItems}
            onMoveFolders={moveFolders}
            onDelete={(id) =>
              run(async () => {
                await vault.deleteFolder(id);
                if (folder === id) selectFolder("all");
              })
            }
          />
        )}
        <ul className="views views-bottom">
          <li>
            <NavLink to={{ pathname: "/vault/trash", search: pageSearch }}>Trash</NavLink>
          </li>
          <li>
            <NavLink to={{ pathname: "/vault/import", search: pageSearch }}>Import</NavLink>
          </li>
          <li>
            <NavLink to={{ pathname: "/vault/export", search: pageSearch }}>Export</NavLink>
          </li>
          {space.team?.kind === "personal" && (
            <li>
              <NavLink to={`/vaults/${space.id}/settings`}>Vault settings</NavLink>
            </li>
          )}
          <li>
            <NavLink to="/teams">Teams</NavLink>
          </li>
          <li>
            <NavLink to="/feedback">
              Feedback{" "}
              {unreadCount > 0 && <span className="count">{unreadCount}</span>}
            </NavLink>
          </li>
          {isOperator && (
            <li>
              <NavLink to="/admin/feedback">
                Admin{" "}
                {adminUnreadCount > 0 && <span className="count">{adminUnreadCount}</span>}
              </NavLink>
            </li>
          )}
          <li>
            <NavLink to="/vault/settings">Settings</NavLink>
          </li>
        </ul>
      </aside>
      <SidebarResizer width={sidebarWidth} onResize={setSidebarWidth} />

      {wide ? (
        <main className="main-wide">
          {notices}
          <Outlet />
        </main>
      ) : (
        <>
          <main className="list-pane" aria-label={heading}>
            <div className="list-head">
              <h1>{heading}</h1>
              <Link className="btn btn-primary" to={{ pathname: "/vault/new", search: all ? "" : listSearch }}>
                New item
              </Link>
            </div>
            {notices}
            <ItemList
              items={matching}
              unsupported={folder === "all" && !q ? shown.flatMap((s) => s.unsupported.filter((u) => u.deletedAt === null).map((u) => ({ ...u, space: s.id }))) : []}
              onTrashUnsupported={(u) => run(async () => shown.find((s) => s.id === u.space)?.vault.deleteItem(u.id))}
              selectedId={openKey}
              search={listSearch}
              spaceOf={all ? (i) => spaceOfItem.get(i)?.label : undefined}
              keyOf={keyOf}
              searchOf={searchOf}
              draggable={!all}
              actions={itemActions}
              tree={folderNode ? { folderId: folderNode.id, children: folderNode.children } : undefined}
              empty={
                q
                  ? `Nothing matches "${q}".`
                  : folder === "all"
                    ? space.id === PERSONAL || all
                      ? "Your vault is empty. Add your first login with New item."
                      : space.team?.kind === "personal"
                        ? "This vault is empty. Add your first login with New item."
                        : "This team has no items yet."
                    : "No items in this view."
              }
            />
          </main>
          <div className="detail-pane">
            {/* Narrow screens show this pane alone, without the list and its notice. */}
            {detailOpen && notices.length > 0 && <div className="narrow-only">{notices}</div>}
            {detailOpen ? <Outlet /> : <p className="detail-empty">Select an item to see its details.</p>}
          </div>
        </>
      )}

      {showRejected && <RejectedPanel spaces={spaces} onClose={() => setShowRejected(false)} />}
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
