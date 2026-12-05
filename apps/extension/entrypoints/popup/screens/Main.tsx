import { useEffect, useRef, useState } from "react";
import { browser } from "wxt/browser";
import { siteOrigin } from "@vault/core";
import { send, type ItemRow as Row, type ItemsView, type PopupState } from "../../../src/messages";
import { ItemRow } from "../components/ItemRow";
import { describeError } from "../errors";
import { VaultSwitcher } from "../components/VaultSwitcher";
import { ItemDetail } from "./ItemDetail";
import { ItemForm } from "./ItemForm";

const EMPTY: ItemsView = { suggested: [], items: [] };

type Tab = { url: string | null; id: number | undefined };

/**
 * Where Main is: the list, one item's details, or the add/edit form (Task 10 fills in the form).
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

export function Main({ state, onSettings, now }: { state: PopupState; onSettings: () => void; now?: () => number }) {
  const tab = useActiveTab();
  const [screen, setScreen] = useState<Screen>({ kind: "list" });
  const [query, setQuery] = useState("");
  const [view, setView] = useState<ItemsView>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const unlocked = state.phase === "unlocked";
  const search = useRef<HTMLInputElement>(null);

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
  const gone = (screen.kind === "detail" || (screen.kind === "form" && screen.item !== null)) && current === null;
  // The item vanished (deleted or synced away): back to the list.
  useEffect(() => {
    if (gone) setScreen({ kind: "list" });
  }, [gone]);

  useEffect(() => {
    if (screen.kind === "list") search.current?.focus();
  }, [screen.kind]);

  const toList = () => setScreen({ kind: "list" });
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
  if (screen.kind === "form" && (screen.item === null || current)) return <ItemForm item={current} tabUrl={tab?.url ?? null} onBack={toList} />;

  const showVault = state.vaultChoice === "all";
  const rows = (list: Row[], suggested: boolean) =>
    list.map((row) => (
      <ItemRow
        key={`${suggested ? "s" : "a"}-${row.vault}-${row.id}`}
        row={row}
        showVault={showVault}
        tabId={tab?.id}
        suggested={suggested}
        now={now}
        onOpen={() => setScreen({ kind: "detail", vault: row.vault, id: row.id })}
      />
    ));

  return (
    <main className="screen main-screen">
      <header className="main-head">
        <VaultSwitcher state={state} />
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
      {(state.status.pending > 0 || state.status.lastError) && (
        <p className="sync-status" role="status">
          {state.status.pending > 0 && `${state.status.pending} change${state.status.pending === 1 ? "" : "s"} waiting to sync. `}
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
        <h2 id="all-h" className="section-title">
          All items
        </h2>
        {view.items.length === 0 ? (
          <p className="lead">{query ? "Nothing matches your search." : "No items yet."}</p>
        ) : (
          <ul className="plain-list">{rows(view.items, false)}</ul>
        )}
      </section>
    </main>
  );
}
