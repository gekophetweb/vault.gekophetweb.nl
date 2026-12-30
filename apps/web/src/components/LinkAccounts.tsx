import { useMemo, useState } from "react";
import { compareNames } from "@vault/core";
import { drawn, type DecryptedItem } from "@vault/vault-client";
import { itemName } from "./ItemList";
import { linkableItems, rowProblems, sameService, type LinkChoice, type LinkRow } from "../totp-link";

const OTHER = "other";

const itemLabel = (i: DecryptedItem) =>
  `${itemName(i)}${i.payload.username ? ` (${drawn(i.payload.username)})` : ""}${i.payload.totp ? " · has a code" : ""}`;

const accountLabel = (r: LinkRow) => `${drawn(r.payload.name)}${r.payload.username ? ` (${drawn(r.payload.username)})` : ""}`;

const toValue = (c: LinkChoice) => (c.kind === "link" ? `item:${c.itemId}` : c.kind);

function fromValue(v: string): LinkChoice {
  if (v.startsWith("item:")) return { kind: "link", itemId: v.slice(5) };
  return v === "skip" ? { kind: "skip" } : { kind: "new" };
}

/**
 * One row per imported account: create a new item for it, leave it out, or put its two-factor code on an item that
 * exists. Items for the same service are offered first; "Another item…" opens the whole vault for that row only (a
 * full list in every row would be thousands of options per row in a big vault).
 */
export function LinkAccounts({
  rows,
  items,
  onChange,
}: {
  rows: LinkRow[];
  items: readonly DecryptedItem[];
  onChange: (rows: LinkRow[]) => void;
}) {
  const live = useMemo(
    () => linkableItems(items).sort((a, b) => compareNames(a.payload.name, b.payload.name)),
    [items],
  );
  const byId = useMemo(() => new Map(live.map((i) => [i.id, i])), [live]);
  const matches = useMemo(() => rows.map((r) => live.filter((i) => sameService(r.payload, i))), [rows, live]);
  const problems = rowProblems(rows, items);
  // Rows showing the full item list: chosen by the user, or linked to an item outside the matches.
  const [browsing, setBrowsing] = useState<ReadonlySet<number>>(new Set());

  const set = (n: number, patch: Partial<LinkRow>) => onChange(rows.map((r, i) => (i === n ? { ...r, ...patch } : r)));

  return (
    <ul className="link-list" aria-label="Accounts">
      {rows.map((r, n) => {
        const c = r.choice;
        const inMatches = c.kind === "link" && matches[n]!.some((i) => i.id === c.itemId);
        const full = browsing.has(n) || (c.kind === "link" && !inMatches);
        const chosen = c.kind === "link" ? byId.get(c.itemId) : undefined;
        const replacing = !!chosen?.payload.totp && chosen.payload.totp.secret !== r.payload.totp?.secret;
        const label = accountLabel(r);
        return (
          <li key={n}>
            <div className="link-account">
              <strong>{drawn(r.payload.name)}</strong>
              {r.payload.username && <span className="hint">{drawn(r.payload.username)}</span>}
            </div>
            <div className="link-choice">
              <select
                aria-label={`Where to put ${label}`}
                value={full ? OTHER : toValue(c)}
                onChange={(e) => {
                  const v = e.target.value;
                  const next = new Set(browsing);
                  if (v === OTHER) {
                    next.add(n);
                    setBrowsing(next);
                    // Nothing chosen from the full list yet: keep the row out until an item is picked.
                    if (c.kind !== "link") set(n, { choice: { kind: "skip" }, replace: false });
                    return;
                  }
                  next.delete(n);
                  setBrowsing(next);
                  set(n, { choice: fromValue(v), replace: false });
                }}
              >
                <option value="new">Create a new item</option>
                <option value="skip">Don&apos;t import</option>
                {matches[n]!.length > 0 && (
                  <optgroup label="Add to a matching item">
                    {matches[n]!.map((i) => (
                      <option key={i.id} value={`item:${i.id}`}>
                        {itemLabel(i)}
                      </option>
                    ))}
                  </optgroup>
                )}
                <option value={OTHER}>Add to another item…</option>
              </select>
              {full && (
                <select
                  aria-label={`Item for ${label}`}
                  value={c.kind === "link" ? c.itemId : ""}
                  onChange={(e) =>
                    set(n, { choice: e.target.value ? { kind: "link", itemId: e.target.value } : { kind: "skip" }, replace: false })
                  }
                >
                  <option value="">Choose an item…</option>
                  {live.map((i) => (
                    <option key={i.id} value={i.id}>
                      {itemLabel(i)}
                    </option>
                  ))}
                </select>
              )}
              {replacing && (
                <label className="check">
                  <input type="checkbox" checked={r.replace} onChange={(e) => set(n, { replace: e.target.checked })} />
                  Replace the two-factor code it has now
                </label>
              )}
              {problems[n] && (
                <p className="field-error" role="alert">
                  {problems[n]}
                </p>
              )}
              {full && c.kind !== "link" && <p className="hint">Not imported until you choose an item.</p>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
