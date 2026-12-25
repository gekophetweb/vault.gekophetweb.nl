import { useState } from "react";
import { filterItems } from "@vault/vault-client";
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
  const deleted = filterItems(view.items, "", { includeDeleted: true })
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
                  <strong>{i.payload.name || "Untitled"}</strong>
                  <span className="hint">
                    {i.payload.username ? `${i.payload.username}. ` : ""}Deleted for good on {purge.toLocaleDateString()}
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

/**
 * Empties the trash of My vault now. Also what doesn't open: junk that someone with a stolen session uploaded counts
 * towards the vault's limits, and nothing else in the app can remove it.
 */
function EmptyTrash({ view }: { view: SpaceView }) {
  const account = useAccount();
  const [withClosed, setWithClosed] = useState(false);
  const closed = view.vault.undecryptable();
  const closedCount = closed.itemIds.length + closed.folderIds.length;
  const trashed = [...view.items, ...view.folders].filter((x) => x.deletedAt !== null).length;
  if (!account || trashed + closedCount === 0) return null;
  const those = `${closedCount} ${closed.folderIds.length > 0 ? "items and folders" : closedCount === 1 ? "item" : "items"} that can't be opened`;
  return (
    <Block title="Empty trash">
      <p className="hint">This deletes everything in the trash for good, on all your devices. It can&apos;t be undone.</p>
      <ReauthForm
        label="Empty trash"
        busyLabel="Emptying…"
        action={async (auth) => {
          await account.emptyPersonalTrash(auth, withClosed ? closed : undefined);
          setWithClosed(false);
        }}
      >
        {closedCount > 0 && (
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={withClosed} onChange={(e) => setWithClosed(e.target.checked)} /> Also delete {those}
            </label>
            <p className="hint">Your key doesn&apos;t open {closedCount === 1 ? "it" : "them"}: damaged, or put there by someone who had one of your sessions but not your password.</p>
          </div>
        )}
      </ReauthForm>
    </Block>
  );
}
