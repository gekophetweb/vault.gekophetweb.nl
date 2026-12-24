import { useEffect, useRef, useState } from "react";
import { browser } from "wxt/browser";
import { siteOrigin } from "@vault/core";
import { send, type FolderRow, type ItemRow as Row, type ItemsView, type PopupState } from "../../../src/messages";
import { FolderTree } from "../components/FolderTree";
import { ItemRow } from "../components/ItemRow";
import { describeError } from "../errors";
import { VaultSwitcher } from "../components/VaultSwitcher";
import { ItemDetail } from "./ItemDetail";
import { ItemForm } from "./ItemForm";

const EMPTY: ItemsView = { suggested: [], items: [] };

type Layout = "folders" | "list";
const LAYOUT_KEY = "vault.listLayout";

/** How "All items" is shown, remembered across popup openings. */
function useLayout(): [Layout, (l: Layout) => void] {
  const [layout, setLayout] = useState<Layout>(() => {
    try {
      return localStorage.getItem(LAYOUT_KEY) === "list" ? "list" : "folders";
    } catch {
      return "folders";
    }
  });
  const set = (l: Layout) => {
    setLayout(l);
    try {
      localStorage.setItem(LAYOUT_KEY, l);
    } catch {
      // Not remembered; it still applies now.
    }
  };
  return [layout, set];
}

type Tab = { url: string | null; id: number | undefined };

/**
 * Where Main is: the list, one item's details, or the add/edit form.
 * Details and the editor hold only the item's key; the row itself comes from the latest list, so
 * they never show a stale password and fall back to the list when the item is gone.
 */
type Screen = { kind: "list" } | { kind: "detail"; vault: string; id: string } | { kind: "form"; item: { vault: string; id: string } | null };

/** The active tab; `url` is null unless it is a web page (so no Fill, no suggestions). */
function useActiveTab(): Tab | null {
  const [tab, setTab] = useState<Tab | null>(null);
  useEffect(() => {
    let live = true;
    browser.tabs.query({ active: true, currentWindow: true }).then(
      ([t]) => {
        if (!live) return;
        const web = t?.url !== undefined && siteOrigin(t.url) !== null;
        setTab({ url: web ? (t?.url ?? null) : null, id: web ? t?.id : undefined });
      },
      () => live && setTab({ url: null, id: undefined }),
    );
    return () => {
      live = false;
    };
  }, []);
  return tab;
}

export function Main({
  state,
  onSettings,
  onVaultSettings,
  onStateChanged,
  now,
}: {
  state: PopupState;
  onSettings: () => void;
  /** Opens the settings of an extra personal vault (shown while one is chosen in the switcher). */
  onVaultSettings?: (id: string) => void;
  /** Asks the background for its state again, after a change made here (vault choice). */
  onStateChanged?: () => void;
  now?: () => number;
}) {
  const tab = useActiveTab();
  const [screen, setScreen] = useState<Screen>({ kind: "list" });
  const [query, setQuery] = useState("");
  const [view, setView] = useState<ItemsView>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const unlocked = state.phase === "unlocked";
  const search = useRef<HTMLInputElement>(null);
  const [layout, setLayout] = useLayout();
  const [folders, setFolders] = useState<Record<string, FolderRow[]>>({});
  // The vaults on show: the chosen one, or all of them (also when the choice is gone).
  const shownVaults =
    state.vaultChoice !== "all" && state.vaults.some((v) => v.id === state.vaultChoice)
      ? state.vaults.filter((v) => v.id === state.vaultChoice)
      : state.vaults;

  // Folders of the shown vaults, asked again on every background change (sync, vault choice).
  useEffect(() => {
    if (!unlocked || layout !== "folders") {
      setFolders({});
      return;
    }
    let live = true;
    const ids = shownVaults.map((v) => v.id);
    Promise.all(
      ids.map((id) =>
        send<FolderRow[]>({ type: "folders", vault: id }).then(
          (f) => [id, Array.isArray(f) ? f : []] as const,
          () => [id, [] as FolderRow[]] as const,
        ),
      ),
    ).then((entries) => live && setFolders(Object.fromEntries(entries)));
    return () => {
      live = false;
    };
    // `shownVaults` is derived from `state`.
  }, [unlocked, layout, state]);

  // Ask again whenever the search, the tab or the background's state (vault choice, sync) changes.
  useEffect(() => {
    if (!unlocked) {
      // Locked: nothing decrypted stays in memory here, whatever mounted this component.
      setView(EMPTY);
      setScreen({ kind: "list" });
      setError(null);
      return;
    }
    if (!tab) return;
    let live = true;
    send<ItemsView>({ type: "items", query, tabUrl: tab.url }).then(
      (v) => {
        if (!live) return;
        setError(null);
        setView(Array.isArray(v?.suggested) && Array.isArray(v?.items) ? v : EMPTY);
      },
      (e) => {
        if (!live) return;
        setView(EMPTY);
        setError(describeError(e));
      },
    );
    return () => {
      live = false;
    };
  }, [query, tab, state, unlocked]);

  const find = (key: { vault: string; id: string } | null): Row | null =>
    key && ([...view.items, ...view.suggested].find((r) => r.vault === key.vault && r.id === key.id) ?? null);
  const current = screen.kind === "detail" ? find(screen) : screen.kind === "form" && screen.item ? find(screen.item) : null;
  // The item vanished (deleted or synced away): the details go back to the list. An open form keeps
  // the user's edits and says so itself.
  const gone = screen.kind === "detail" && current === null;
  useEffect(() => {
    if (gone) setScreen({ kind: "list" });
  }, [gone]);

  useEffect(() => {
    if (screen.kind === "list") search.current?.focus();
  }, [screen.kind]);

  const toList = () => setScreen({ kind: "list" });
  // After a save, refresh the list first: a new item isn't in it yet, and a detail screen whose item
  // isn't found would fall straight back to the list.
  const showSaved = async (saved: { vault: string; id: string }) => {
    if (tab) {
      try {
        const v = await send<ItemsView>({ type: "items", query, tabUrl: tab.url });
        if (Array.isArray(v?.suggested) && Array.isArray(v?.items)) setView(v);
      } catch {
        // The next refresh reports it; show the details with the list we have.
      }
    }
    setScreen({ kind: "detail", ...saved });
  };
  if (!unlocked) return null;
  if (screen.kind === "detail" && current) {
    return (
      <ItemDetail
        row={current}
        tabUrl={tab?.url ?? null}
        tabId={tab?.id}
        now={now}
        onBack={toList}
        onEdit={() => setScreen({ kind: "form", item: { vault: current.vault, id: current.id } })}
      />
    );
  }
  if (screen.kind === "form") {
    return (
      <ItemForm
        // A fresh form for each opening; the live row only tells it whether the item is still there.
        key={screen.item ? `${screen.item.vault}/${screen.item.id}` : "new"}
        target={screen.item}
        item={current}
        tabUrl={tab?.url ?? null}
        vaults={state.vaults}
        vaultChoice={state.vaultChoice}
        onBack={() => setScreen(screen.item ? { kind: "detail", ...screen.item } : { kind: "list" })}
        onSaved={showSaved}
      />
    );
  }

  // A chosen vault that is gone lists every vault, as "all" does: then each row says whose it is.
  const showVault = !state.vaults.some((v) => v.id === state.vaultChoice);
  const chosenPersonal = state.vaults.find((v) => v.id === state.vaultChoice && v.kind === "personal");
  const rows = (list: Row[], suggested: boolean) => list.map((row) => rowOf(row, suggested));
  const rowOf = (row: Row, suggested: boolean) => (
      <ItemRow
        key={`${suggested ? "s" : "a"}-${row.vault}-${row.id}`}
        row={row}
        showVault={showVault}
        tabId={tab?.id}
        now={now}
        onOpen={() => setScreen({ kind: "detail", vault: row.vault, id: row.id })}
        onEdit={() => setScreen({ kind: "form", item: { vault: row.vault, id: row.id } })}
      />
  );

  return (
    <main className="screen main-screen">
      {state.notice && (
        <p className="notice" role="status">
          {state.notice}{" "}
          <button type="button" className="btn btn-small" onClick={() => void send({ type: "dismissNotice" }).catch(() => undefined)}>
            OK
          </button>
        </p>
      )}
      <header className="main-head">
        <VaultSwitcher state={state} onStateChanged={onStateChanged} />
        {onVaultSettings && chosenPersonal && (
          <button type="button" className="btn btn-small" aria-label="Vault settings" title="Vault settings" onClick={() => onVaultSettings(chosenPersonal.id)}>
            ⚙
          </button>
        )}
        <button type="button" className="btn btn-small" aria-label="Add item" title="Add item" onClick={() => setScreen({ kind: "form", item: null })}>
          +
        </button>
        <button type="button" className="btn btn-small" onClick={onSettings}>
          Settings
        </button>
      </header>
      <input
        ref={search}
        type="search"
        role="searchbox"
        aria-label="Search"
        placeholder="Search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {state.status.warnings.map((w) => (
        <p key={w} className="notice" role="alert">
          {w}
        </p>
      ))}
      {(state.status.pending > 0 || state.status.rejected > 0 || state.status.lastError) && (
        <p className="sync-status" role="status">
          {state.status.pending > 0 && `${state.status.pending} change${state.status.pending === 1 ? "" : "s"} waiting to sync. `}
          {state.status.rejected > 0 && `${state.status.rejected} change${state.status.rejected === 1 ? "" : "s"} the server refused. `}
          {state.status.lastError}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {view.suggested.length > 0 && (
        <section aria-labelledby="suggested-h">
          <h2 id="suggested-h" className="section-title">
            Suggested for this site
          </h2>
          <ul className="plain-list">{rows(view.suggested, true)}</ul>
        </section>
      )}
      <section aria-labelledby="all-h">
        <div className="section-head">
          <h2 id="all-h" className="section-title">
            All items
          </h2>
          <div className="layout-switch" role="group" aria-label="Show items as">
            <button type="button" aria-pressed={layout === "folders"} onClick={() => setLayout("folders")}>
              Folders
            </button>
            <button type="button" aria-pressed={layout === "list"} onClick={() => setLayout("list")}>
              List
            </button>
          </div>
        </div>
        {view.items.length === 0 ? (
          <p className="lead">{query ? "Nothing matches your search." : "No items yet."}</p>
        ) : layout === "folders" ? (
          <FolderTree vaults={shownVaults} folders={folders} rows={view.items} searching={query.trim() !== ""} renderRow={(r) => rowOf(r, false)} />
        ) : (
          <ul className="plain-list">{rows(view.items, false)}</ul>
        )}
      </section>
    </main>
  );
}
