import { useEffect, useRef, useState } from "react";
import { browser } from "wxt/browser";
import { siteOrigin } from "@vault/core";
import { send, type ItemRow as Row, type ItemsView, type PopupState } from "../../../src/messages";
import { ItemRow } from "../components/ItemRow";
import { VaultSwitcher } from "../components/VaultSwitcher";
import { ItemDetail } from "./ItemDetail";
import { ItemForm } from "./ItemForm";

type Tab = { url: string | null; id: number | undefined };

/** Where Main is: the list, one item's details, or the add/edit form (Task 10 fills in the form). */
type Screen = { kind: "list" } | { kind: "detail"; row: Row } | { kind: "form"; row: Row | null };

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
  const [view, setView] = useState<ItemsView>({ suggested: [], items: [] });
  const search = useRef<HTMLInputElement>(null);

  // Ask again whenever the search, the tab or the background's state (vault choice, sync) changes.
  useEffect(() => {
    if (!tab) return;
    let live = true;
    send<ItemsView>({ type: "items", query, tabUrl: tab.url }).then(
      (v) => live && Array.isArray(v?.suggested) && Array.isArray(v?.items) && setView(v),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [query, tab, state]);

  useEffect(() => {
    if (screen.kind === "list") search.current?.focus();
  }, [screen.kind]);

  const toList = () => setScreen({ kind: "list" });
  if (screen.kind === "detail") {
    return (
      <ItemDetail
        row={screen.row}
        tabUrl={tab?.url ?? null}
        tabId={tab?.id}
        now={now}
        onBack={toList}
        onEdit={() => setScreen({ kind: "form", row: screen.row })}
      />
    );
  }
  if (screen.kind === "form") return <ItemForm item={screen.row} tabUrl={tab?.url ?? null} onBack={toList} />;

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
        onOpen={() => setScreen({ kind: "detail", row })}
      />
    ));

  return (
    <main className="screen main-screen">
      <header className="main-head">
        <VaultSwitcher state={state} />
        <button type="button" className="btn btn-small" aria-label="Add item" title="Add item" onClick={() => setScreen({ kind: "form", row: null })}>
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
