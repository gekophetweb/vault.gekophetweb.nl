import { useState } from "react";
import { drawn, filterItems } from "@vault/vault-client";
import { itemName } from "../components/ItemList";
import { ReauthForm } from "../components/ReauthForm";
import { describeError } from "../errors";
import { useAccount, useCurrentSpace, useSession, type SpaceView } from "../session-context";
import { Block } from "./settings-security";

const PURGE_DAYS = 30;

export function TrashPage() {
  const session = useSession();
  const view = useCurrentSpace();
  const [error, setError] = useState<string | null>(null);
  if (!view) return null;
  const deleted = [
    ...filterItems(view.items, "", { includeDeleted: true }).map((i) => ({ id: i.id, deletedAt: i.deletedAt, name: itemName(i), username: drawn(i.payload.username ?? "") })),
    ...view.unsupported.map((u) => ({ id: u.id, deletedAt: u.deletedAt, name: "An item that can't be opened here", username: "" })),
  ]
    .filter((i) => i.deletedAt !== null)
    .sort((a, b) => (b.deletedAt ?? "").localeCompare(a.deletedAt ?? ""));

  return (
    <section className="page">
      <h1>Trash</h1>
      <p className="lead">Items in the trash are deleted for good {PURGE_DAYS} days after you moved them here.</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {deleted.length === 0 ? (
        <p className="empty">The trash is empty.</p>
      ) : (
        <ul className="trash-list">
          {deleted.map((i) => {
            const purge = new Date(Date.parse(i.deletedAt!) + PURGE_DAYS * 86_400_000);
            return (
              <li key={i.id}>
                <div>
                  <strong>{i.name}</strong>
                  <span className="hint">
                    {i.username ? `${i.username}. ` : ""}Deleted for good on {purge.toLocaleDateString()}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    try {
                      await view.vault.restoreItem(i.id);
                      session.noteWrite();
                    } catch (e) {
                      setError(describeError(e));
                    }
                  }}
                >
                  Restore
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {view.team === null && <EmptyTrash view={view} />}
    </section>
  );
}

/** What emptying the trash is about; `rows` tells what is in it, and what can't be opened, apart. */
function contents(vault: SpaceView["vault"]) {
  const closed = vault.undecryptable();
  const trashed = [...vault.items(), ...vault.folders()].filter((x) => x.deletedAt !== null).map((x) => x.id);
  const closedIds = [...closed.itemIds, ...closed.folderIds];
  return { closed, closedCount: closedIds.length, trashed: trashed.length, rows: [...trashed, ...closedIds.map((id) => `closed:${id}`)] };
}

/**
 * Empties the trash of My vault now. Also what doesn't open: junk that someone with a stolen session uploaded counts
 * towards the vault's limits, and nothing else in the app can remove it.
 */
function EmptyTrash({ view }: { view: SpaceView }) {
  const account = useAccount();
  const session = useSession();
  const [withClosed, setWithClosed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const { closed, closedCount, trashed, rows } = contents(view.vault);
  // What was in it when the user came here, or was last told: also a sync while they type the password brings more.
  const [told, setTold] = useState<ReadonlySet<string>>(() => new Set(rows));
  if (!account || trashed + closedCount === 0) return null;
  const those = `${closedCount} ${closed.folderIds.length > 0 ? "items and folders" : closedCount === 1 ? "item" : "items"} that can't be opened`;
  return (
    <Block title="Empty trash">
      <p className="hint">This deletes everything in the trash ({trashed} {trashed === 1 ? "item or folder" : "items and folders"}) for good, on all your devices. It can&apos;t be undone.</p>
      {notice && (
        <p className="notice notice-warn" role="status">
          {notice}
        </p>
      )}
      <ReauthForm
        label="Empty trash"
        busyLabel="Emptying…"
        action={async (auth) => {
          setNotice(null);
          // Nobody confirmed what came in since: a stolen session could put live items in the trash just before this, and
          // another device could have repaired one that couldn't be opened (security review 2026-12-25, eighth round).
          await session.syncAndWait();
          const now = contents(view.vault);
          if (now.rows.some((r) => !told.has(r))) {
            setTold(new Set(now.rows));
            throw new Error(
              `Your vault changed in the meantime. The trash now holds ${now.trashed} ${now.trashed === 1 ? "item or folder" : "items and folders"}${now.closedCount > 0 ? `, and ${now.closedCount} can't be opened` : ""}. Look through the list above, then empty the trash again.`,
            );
          }
          await account.emptyPersonalTrash(auth, withClosed ? closed : undefined);
          setWithClosed(false);
          if (contents(view.vault).trashed > 0) setNotice("Something was moved to the trash while it was emptied. That was kept: look through the list above.");
        }}
      >
        {closedCount > 0 && (
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={withClosed} onChange={(e) => setWithClosed(e.target.checked)} /> Also delete {those}
            </label>
            <p className="hint">
              Your key doesn&apos;t open {closedCount === 1 ? "it" : "them"}: damaged, or put there by someone who had one of your sessions but not your
              password. They can also be your own items that were overwritten, and another device may still have the good copies: open Vault on your other
              devices first, let them sync, and look here again.
            </p>
          </div>
        )}
      </ReauthForm>
    </Block>
  );
}
