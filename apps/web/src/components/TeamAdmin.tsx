import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import type { TeamNotes } from "@vault/core";
import type { TeamView, VaultAccount } from "@vault/vault-client";
import { describeError } from "../errors";
import { Block } from "../routes/settings-security";
import { useVaultView } from "../session-context";
import { itemName } from "./ItemList";

type Members = Awaited<ReturnType<VaultAccount["members"]>>;

/** The exact notice shown for every member who lost access. */
export const removalNotice = (email: string) =>
  `${email} no longer has access. They may have seen or copied these passwords before. Change them to be safe.`;

const Alert = ({ error }: { error: string | null }) =>
  error ? (
    <p className="form-error" role="alert">
      {error}
    </p>
  ) : null;

/** Team admin blocks of /teams/:id/settings: open invites, and the passwords to change after a removal. */
export function InvitesBlock({ account, team, members, onChanged }: { account: VaultAccount; team: TeamView; members: Members; onChanged: () => Promise<void> }) {
  const id = useId();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onChanged();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const invite = (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim() || busy) return;
    void run(async () => {
      await account.invite(team.id, email.trim());
      setEmail("");
    });
  };
  const invites = members.invites ?? [];
  return (
    <Block title="Invites">
      {invites.length === 0 ? (
        <p className="hint">No open invites.</p>
      ) : (
        <ul className="device-list">
          {invites.map((i) => (
            <li key={i.id}>
              <div>
                <strong>{i.email}</strong>
                <span className="hint">Open until {new Date(i.expiresAt).toLocaleDateString()}.</span>
              </div>
              <button
                type="button"
                className="btn btn-small btn-quiet"
                aria-label={`Revoke the invite for ${i.email}`}
                disabled={busy}
                onClick={() => run(() => account.revokeInvite(team.id, i.id))}
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={invite} noValidate>
        <div className="field">
          <label htmlFor={`${id}-email`}>Email address</label>
          <input id={`${id}-email`} type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
          <p className="hint">They sign in, accept the invite under Teams, and then you confirm them here.</p>
        </div>
        <Alert error={error} />
        <button type="submit" className="btn" disabled={busy || !email.trim()}>
          Send invite
        </button>
      </form>
    </Block>
  );
}

/** For each member who lost access: the team's items they could see, to change and tick off. */
export function PasswordsToChange({ account, team, pending }: { account: VaultAccount; team: TeamView; pending: { email: string }[] }) {
  const view = useVaultView(team.id);
  const [notes, setNotes] = useState<TeamNotes | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Saves run one at a time, each built on the notes the previous one left (no lost ticks).
  const latest = useRef<TeamNotes | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const saves = useRef(0);
  // Reloaded when the team or its key changes (a rotation rewrites the notes), not on every emit.
  useEffect(() => {
    let live = true;
    const before = saves.current;
    account.notes(team.id).then(
      (n) => {
        // A save that started after this fetch has newer notes: keep those.
        if (!live || saves.current !== before) return;
        latest.current = n;
        setNotes(n);
      },
      (e: unknown) => live && setError(describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [account, team.id, team.keyVersion]);
  const items = view?.items;
  const live = useMemo(() => new Map((items ?? []).filter((i) => i.deletedAt === null).map((i) => [i.id, i])), [items]);
  // Any admin writes this list. Comparing each entry with every other one, at each change in the team, kept the other admins
  // from the page where they would remove them (security audit 2026-12-31, sixteenth round).
  const removals = useMemo(
    () =>
      (notes?.removals ?? [])
        .map((r) => {
          const done = new Set(r.done);
          return { ...r, todo: r.itemIds.filter((x) => live.has(x) && !done.has(x)) };
        })
        .filter((r) => r.todo.length > 0),
    [notes, live],
  );
  if (!notes || !view) return error ? <Alert error={error} /> : null;
  const waiting = pending.filter((p) => !notes.removals.some((r) => r.email === p.email));
  if (removals.length === 0 && waiting.length === 0) return null;

  const markChanged = (at: string, email: string, itemId: string) => {
    setError(null);
    saves.current++;
    const run = queue.current.then(async () => {
      const base = latest.current ?? notes;
      const next: TeamNotes = {
        removals: base.removals.map((r) =>
          r.email === email && r.at === at && !r.done.includes(itemId) ? { ...r, done: [...r.done, itemId] } : r,
        ),
      };
      try {
        await account.saveNotes(team.id, next);
        latest.current = next;
        setNotes(next);
      } catch (e) {
        setError(describeError(e));
      }
    });
    queue.current = run;
    return run;
  };

  return (
    <Block title="Passwords to change">
      {waiting.map((p) => (
        <p key={`pending-${p.email}`} className="notice notice-warn">
          {removalNotice(p.email)}
        </p>
      ))}
      {removals.map((r) => (
        <div key={`${r.email}-${r.at}`}>
          <p className="notice notice-warn">{removalNotice(r.email)}</p>
          <ul className="device-list">
            {r.todo.map((itemId) => {
              const name = itemName(live.get(itemId)!);
              return (
                <li key={itemId}>
                  <span>{name}</span>
                  <button
                    type="button"
                    className="btn btn-small"
                    aria-label={`Mark ${name} as changed`}
                    onClick={() => markChanged(r.at, r.email, itemId)}
                  >
                    Changed
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      <Alert error={error} />
    </Block>
  );
}
