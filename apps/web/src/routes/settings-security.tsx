import { useCallback, useEffect, useId, useReducer, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import QRCode from "qrcode";
import { ApiError, type SessionDto } from "@vault/api-client";
import { VaultError, createRecoveryMaterial, rewrapForNewPassword } from "@vault/core";
import { PASSWORD_PER_SERVER, PERSONAL_VAULT_MISSING, materialApplied, replyLost, shownName } from "@vault/vault-client";
import { MasterPasswordField } from "../components/MasterPasswordField";
import { ReauthForm } from "../components/ReauthForm";
import { RecoveryKeyBox } from "../components/RecoveryKeyStep";
import { SecretInput } from "../components/SecretInput";
import { StrengthMeter, strengthOk } from "../components/StrengthMeter";
import { describeError } from "../errors";
import { useAccount, useSession, useSessionState, useTeams } from "../session-context";

export type AccountInfo = { email: string; twoFactorEnabled: boolean };

/** A titled block of the settings page; the heading names the region. */
export function Block({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="settings-block" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  );
}

const Alert = ({ error }: { error: string | null }) =>
  error ? (
    <p className="form-error" role="alert">
      {error}
    </p>
  ) : null;

/** Busy flag and error text around one async action. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(describeError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

// ---- change password ----

export function PasswordSection({ twoFactorEnabled = false }: { twoFactorEnabled?: boolean }) {
  const session = useSession();
  const { email } = useSessionState();
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const showCode = twoFactorEnabled || needCode;
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [next2, setNext2] = useState("");
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();
  const id = useId();
  const mismatch = next2 !== "" && next !== next2;
  const ok = cur !== "" && strengthOk(next) && next === next2 && (!showCode || code !== "");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ok) return;
    setDone(false);
    const changed = await run(async () => {
      // Whose password it is: someone else may be signed in by the time the server answers.
      const { userId } = session.state();
      // Checked on this device first (no network call for a wrong password).
      const { authKey: currentAuthKey, accountKey } = await session.confirmPassword(cur);
      try {
        const material = await rewrapForNewPassword(accountKey, next);
        try {
          await session.api.changePassword({ currentAuthKey, ...material, ...(showCode ? { totpCode: code.trim() } : {}) });
        } catch (err) {
          if (err instanceof ApiError && err.code === "totp_required") setNeedCode(true);
          if (!email || !replyLost(err)) throw err;
          // The answer got lost: the server's salt tells whether the change went through.
          const applied = await materialApplied(session.api, email, material.salt);
          if (applied === null) {
            throw new VaultError("password_uncertain", "The server didn't answer, so it isn't clear whether your password was changed. Next time, try the new one first, then the old one.");
          }
          if (!applied) throw err;
        }
        // Offline unlock must use the new password from now on.
        await session.updateAccountCache(userId, material);
      } finally {
        accountKey.fill(0);
      }
    });
    if (changed) {
      setCur("");
      setNext("");
      setNext2("");
      setCode("");
      setDone(true);
    }
  };

  return (
    <Block title="Master password">
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor={`${id}-cur`}>Current master password</label>
          <SecretInput id={`${id}-cur`} value={cur} onChange={setCur} autoComplete="current-password" />
        </div>
        <div className="field">
          <label htmlFor={`${id}-new`}>New master password</label>
          <SecretInput id={`${id}-new`} value={next} onChange={setNext} autoComplete="new-password" />
          <StrengthMeter password={next} />
          <p className="hint">{PASSWORD_PER_SERVER}</p>
        </div>
        <div className="field">
          <label htmlFor={`${id}-new2`}>Repeat new master password</label>
          <SecretInput id={`${id}-new2`} value={next2} onChange={setNext2} autoComplete="new-password" />
          {mismatch && <p className="field-error">The passwords don&apos;t match.</p>}
        </div>
        {showCode && (
          <div className="field">
            <label htmlFor={`${id}-code`}>Code from your authenticator app</label>
            <input
              id={`${id}-code`}
              className="mono code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={10}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
            />
          </div>
        )}
        <Alert error={error} />
        {done && (
          <p className="notice" role="status">
            Master password changed. Other devices were signed out.
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={!ok || busy}>
          {busy ? "Working…" : "Change master password"}
        </button>
      </form>
    </Block>
  );
}

// ---- recovery key ----

type RecoveryStage = { s: "idle" } | { s: "show"; recoveryKey: string; recoveryAuth: string; wrappedAccountKeyRecovery: string; currentAuthKey: string } | { s: "done" };

/**
 * Makes a new recovery key (a leaked one, or after a recovery): the old one stops working. The new key is shown and
 * must be saved before it is sent, so an answer lost on the way never leaves the account with a key nobody saw.
 */
export function RecoveryKeySection({ twoFactorEnabled = false }: { twoFactorEnabled?: boolean }) {
  const session = useSession();
  const { email } = useSessionState();
  const [stage, setStage] = useState<RecoveryStage>({ s: "idle" });
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const showCode = twoFactorEnabled || needCode;
  const { busy, error, run } = useAction();
  const id = useId();

  const prepare = async (e: FormEvent) => {
    e.preventDefault();
    if (!pw || busy) return;
    await run(async () => {
      // Checked on this device first (no network call for a wrong password).
      const { authKey: currentAuthKey, accountKey } = await session.confirmPassword(pw);
      try {
        const fresh = await createRecoveryMaterial(accountKey);
        setStage({ s: "show", ...fresh, currentAuthKey });
      } finally {
        accountKey.fill(0);
      }
    });
  };

  const send = async () => {
    if (stage.s !== "show") return;
    const { recoveryAuth, wrappedAccountKeyRecovery, currentAuthKey } = stage;
    const ok = await run(async () => {
      try {
        await session.api.changeRecoveryKey({
          currentAuthKey,
          recoveryAuth,
          wrappedAccountKeyRecovery,
          ...(showCode ? { totpCode: code.trim() } : {}),
        });
      } catch (err) {
        if (err instanceof ApiError && err.code === "totp_required") setNeedCode(true);
        throw err;
      }
    });
    if (ok) {
      setPw("");
      setCode("");
      setStage({ s: "done" });
    }
  };

  return (
    <Block title="Recovery key">
      {stage.s === "show" ? (
        <>
          <p>Save this new recovery key. Once you use it, your old recovery key stops working.</p>
          {showCode && (
            <div className="field">
              <label htmlFor={`${id}-code`}>Code from your authenticator app</label>
              <input
                id={`${id}-code`}
                className="mono code-input"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={10}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
              />
            </div>
          )}
          <Alert error={error} />
          <RecoveryKeyBox recoveryKey={stage.recoveryKey} email={email ?? ""} doneLabel={busy ? "Working…" : "Use this recovery key"} onDone={() => void send()} />
          <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => setStage({ s: "idle" })}>
            Cancel
          </button>
        </>
      ) : (
        <form onSubmit={prepare} noValidate>
          <p className="hint">
            Make a new recovery key if yours may have been seen by someone else, or after you used it. The old one stops
            working.
          </p>
          <div className="field">
            <label htmlFor={`${id}-pw`}>Master password</label>
            <SecretInput id={`${id}-pw`} value={pw} onChange={setPw} autoComplete="current-password" />
          </div>
          <Alert error={error} />
          {stage.s === "done" && (
            <p className="notice" role="status">
              New recovery key saved. The old one no longer works.
            </p>
          )}
          <button type="submit" className="btn" disabled={!pw || busy}>
            {busy ? "Working…" : "Make a new recovery key"}
          </button>
        </form>
      )}
    </Block>
  );
}

// ---- account-key rotation ----

/** Teams still waiting for an admin to change their key after a re-encryption (none: nothing shown). */
function WaitingTeams({ teams }: { teams: readonly { id: string; name: string; since?: string }[] }) {
  if (teams.length === 0) return null;
  return (
    <div className="notice" role="status">
      <p>Waiting for an admin to change the key of:</p>
      <ul>
        {teams.map((t) => (
          <li key={t.id}>{shownName(t)}</li>
        ))}
      </ul>
      <p className="hint">This happens the next time one of their admins opens the vault app.</p>
    </div>
  );
}

const UNNAMED_VAULT = "A vault whose name this device doesn't have";

/**
 * Re-encrypts the whole vault under a new account key (someone may have had it unlocked, or held the old recovery
 * key), with a new recovery key shown once afterwards. The master password stays; other devices are signed out.
 */
export function ReencryptSection({ twoFactorEnabled = false }: { twoFactorEnabled?: boolean }) {
  const session = useSession();
  const { email } = useSessionState();
  // Read from the session on every render: reopening the vault under the new key remounts this screen.
  const recoveryKey = session.unsavedRecoveryKey();
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [done, setDone] = useState(false);
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const showCode = twoFactorEnabled || needCode;
  const { busy, error, run } = useAction();
  const id = useId();
  // Teams where only an admin can change the key: whoever had the old key still knows the current one until then.
  const teams = useTeams();
  const waiting = teams.filter((t) => t.kind === "team" && t.role !== "admin" && t.rotationPending);
  // With the signing key replaced too, each team's admins check the new key with this user again.
  const account = useAccount();
  const rechecks = account?.rotateSignKey === true;
  /** Personal vaults the last try stopped on (PERSONAL_VAULT_MISSING) that this device doesn't see listed either. */
  const [gone, setGone] = useState<readonly { id: string; name: string | null }[]>([]);
  const one = gone.length === 1;
  const recheck = teams.filter((t) => t.kind === "team");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pw || busy || (showCode && !code.trim())) return;
    setDone(false);
    setGone([]);
    await run(async () => {
      try {
        await session.rotateAccountKey(pw, showCode ? code.trim() : undefined);
        setPw("");
        setCode("");
      } catch (err) {
        if (err instanceof ApiError && err.code === "totp_required") setNeedCode(true);
        if (account && err instanceof VaultError && err.code === PERSONAL_VAULT_MISSING) {
          setGone(account.missingVaults().map((id) => ({ id, name: account.missingVaultName(id) })));
        }
        throw err;
      }
    });
  };

  const forgetGone = () => {
    if (!account) return;
    const list = gone.map((v) => `- ${v.name ?? UNNAMED_VAULT}`).join("\n");
    if (!window.confirm(`Take ${one ? "this vault" : `these ${gone.length} vaults`} off your list? Only do this if you deleted ${one ? "it" : "them"} yourself.\n\n${list}`)) return;
    void run(async () => {
      // Exactly the ones shown: the server may have hidden another since.
      await account.forgetMissingVaults(gone.map((v) => v.id));
      setGone([]);
    });
  };

  return (
    <Block title="Re-encrypt vault">
      {recoveryKey ? (
        <>
          <p>Your vault is re-encrypted and your other devices are signed out. Save your new recovery key: the old one no longer works.</p>
          <WaitingTeams teams={waiting} />
          <RecoveryKeyBox
            recoveryKey={recoveryKey}
            email={email ?? ""}
            doneLabel="Done"
            onDone={() => {
              session.recoveryKeySaved();
              rerender();
              setDone(true);
            }}
          />
        </>
      ) : (
        <form onSubmit={submit} noValidate>
          <p className="hint">
            Puts your vaults under new encryption keys and makes a new recovery key. Do this if someone may have had your
            vault open, or your recovery key. Your master password stays the same; your other devices are signed out.
            Your other personal vaults and the teams you're an admin of get new keys too. In teams where you aren't an
            admin, an admin's app changes the team key the next time it's open; until then, someone who had your vault
            open could still read those teams.
          </p>
          {rechecks && (
            <div className="notice" role="status">
              <p>
                Your teammates will need to check the safety number with you again, once per team. Until they do, you keep
                access, but can&apos;t take part in new team keys.
              </p>
              {recheck.length > 0 && (
                <ul>
                  {recheck.map((t) => (
                    <li key={t.id}>{shownName(t)}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="field">
            <label htmlFor={`${id}-pw`}>Master password</label>
            <SecretInput id={`${id}-pw`} value={pw} onChange={setPw} autoComplete="current-password" />
          </div>
          {showCode && (
            <div className="field">
              <label htmlFor={`${id}-code`}>Code from your authenticator app</label>
              <input
                id={`${id}-code`}
                className="mono code-input"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={10}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
              />
            </div>
          )}
          <Alert error={error} />
          {gone.length > 0 && (
            <div className="notice notice-warn">
              <p>
                If you deleted {one ? "this vault" : `these ${gone.length} vaults`} yourself, take {one ? "it" : "them"} off
                your list and try again. If you didn&apos;t, don&apos;t: the server may be hiding {one ? "it" : "them"}.
              </p>
              <ul>
                {gone.map((v) => (
                  <li key={v.id}>{v.name ?? UNNAMED_VAULT}</li>
                ))}
              </ul>
              <button type="button" className="btn btn-quiet" disabled={busy} onClick={forgetGone}>
                I deleted {one ? "it" : "them"}
              </button>
            </div>
          )}
          {done && (
            <>
              <p className="notice" role="status">
                Your vault is re-encrypted.
              </p>
              <WaitingTeams teams={waiting} />
            </>
          )}
          <button type="submit" className="btn" disabled={!pw || busy || (showCode && !code.trim())}>
            {busy ? "Re-encrypting…" : "Re-encrypt vault"}
          </button>
        </form>
      )}
    </Block>
  );
}

// ---- two-step verification ----

type TwoFactorStage =
  | { s: "idle" }
  | { s: "auth" }
  | { s: "enroll"; secret: string; qr: string }
  | { s: "disable" };

export function TwoFactorSection({ info, loadError, onChanged }: { info: AccountInfo | null; loadError: boolean; onChanged: () => void }) {
  const session = useSession();
  const [stage, setStage] = useState<TwoFactorStage>({ s: "idle" });
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [keySaved, setKeySaved] = useState(false);
  const { busy, error, setError, run } = useAction();
  const id = useId();

  const reset = () => {
    setStage({ s: "idle" });
    setPw("");
    setCode("");
    setKeySaved(false);
    setError(null);
  };

  const begin = async (e: FormEvent) => {
    e.preventDefault();
    await run(async () => {
      const { authKey, accountKey } = await session.confirmPassword(pw);
      accountKey.fill(0);
      const { secret, otpauthUri } = await session.api.twoFactorSetup({ authKey });
      // An SVG data: URL (the page's CSP allows img-src data:). The URI carries the secret, so it is never logged.
      const svg = await QRCode.toString(otpauthUri, {
        type: "svg",
        margin: 2,
        errorCorrectionLevel: "M",
        color: { dark: "#000000", light: "#ffffff" },
      });
      setPw("");
      setStage({ s: "enroll", secret, qr: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` });
    });
  };

  const enable = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(async () => {
      await session.api.twoFactorEnable({ code: code.trim() });
    });
    if (ok) {
      reset();
      onChanged();
    }
  };

  const disable = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(async () => {
      const { authKey, accountKey } = await session.confirmPassword(pw);
      accountKey.fill(0);
      await session.api.twoFactorDisable({ authKey, code: code.trim() });
    });
    if (ok) {
      reset();
      onChanged();
    }
  };

  return (
    <Block title="Two-step verification">
      {info === null ? (
        <p className="hint">{loadError ? "Couldn't load this setting. Check your connection and reload." : "Loading…"}</p>
      ) : (
        <>
          <p>
            <strong>Two-step verification is {info.twoFactorEnabled ? "on" : "off"}.</strong> When it is on, signing in
            needs a code from an authenticator app as well as your master password.
          </p>
          <p className="notice notice-warn">
            With two-step verification on, losing the authenticator alone blocks new sign-ins and recovery on this
            account: both need a code from it. Keep the manual key somewhere safe, so you can set up the authenticator
            again.
          </p>
        </>
      )}

      {info && !info.twoFactorEnabled && stage.s === "idle" && (
        <button type="button" className="btn" onClick={() => setStage({ s: "auth" })}>
          Set up two-step verification
        </button>
      )}
      {info?.twoFactorEnabled && stage.s === "idle" && (
        <button type="button" className="btn danger" onClick={() => setStage({ s: "disable" })}>
          Turn off two-step verification
        </button>
      )}

      {stage.s === "auth" && (
        <form onSubmit={begin} noValidate>
          <MasterPasswordField value={pw} onChange={setPw} hint="Enter your master password to confirm it's you." />
          <Alert error={error} />
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={pw === "" || busy}>
              {busy ? "Working…" : "Continue"}
            </button>
            <button type="button" className="btn btn-quiet" onClick={reset}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {stage.s === "enroll" && (
        <form onSubmit={enable} noValidate>
          <p>Scan this code with your authenticator app, or type the key in by hand.</p>
          <img className="qr" src={stage.qr} alt="QR code for your authenticator app" width={192} height={192} />
          <p className="hint">Key for manual entry</p>
          <p>
            <code className="mono recovery-key">{stage.secret}</code>
          </p>
          <div className="field">
            <label htmlFor={`${id}-code`}>Code from your authenticator app</label>
            <input
              id={`${id}-code`}
              className="mono code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={10}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
            />
          </div>
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={keySaved} onChange={(e) => setKeySaved(e.target.checked)} />
              I saved the manual key in a safe place
            </label>
          </div>
          <Alert error={error} />
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={code === "" || !keySaved || busy}>
              {busy ? "Working…" : "Turn on"}
            </button>
            <button type="button" className="btn btn-quiet" onClick={reset}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {stage.s === "disable" && (
        <form onSubmit={disable} noValidate>
          <MasterPasswordField value={pw} onChange={setPw} />
          <div className="field">
            <label htmlFor={`${id}-dcode`}>Code from your authenticator app</label>
            <input
              id={`${id}-dcode`}
              className="mono code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={10}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
            />
          </div>
          <Alert error={error} />
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={pw === "" || code === "" || busy}>
              {busy ? "Working…" : "Turn off"}
            </button>
            <button type="button" className="btn btn-quiet" onClick={reset}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </Block>
  );
}

// ---- devices (sessions) ----

export function DevicesSection() {
  const session = useSession();
  const navigate = useNavigate();
  const [list, setList] = useState<SessionDto[] | null>(null);
  /** There are older ones than the list shows. */
  const [more, setMore] = useState(false);
  /** The device that takes the master password to sign out: it signed in after this one. */
  const [asking, setAsking] = useState<string | null>(null);
  const { busy, error, setError, run } = useAction();

  const load = useCallback(async () => {
    try {
      const page = await session.api.listSessions();
      setList(page.sessions);
      setMore(page.more ?? false);
    } catch (e) {
      setError(describeError(e));
    }
  }, [session, setError]);
  useEffect(() => {
    void load();
  }, [load]);

  const showMore = () =>
    run(async () => {
      const page = await session.api.listSessions(list?.at(-1)?.id);
      setList((l) => [...(l ?? []), ...page.sessions.filter((s) => !l?.some((x) => x.id === s.id))]);
      setMore(page.more ?? false);
    });

  const revoke = async (s: SessionDto) => {
    // Of every vault: signing out here deletes them all.
    const pending = s.current ? await session.pendingCount() : 0;
    const { userId } = session.state();
    const lost = pending > 0 ? ` ${pending} unsynced change${pending === 1 ? "" : "s"} will be lost.` : "";
    const msg = s.current
      ? `Sign out of this device?${lost}`
      : `Sign out "${s.deviceName}"? It will need your master password to sign in again.`;
    if (!window.confirm(msg)) return;
    setAsking(null);
    await run(async () => {
      try {
        await session.api.revokeSession(s.id);
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== "password_required") throw e;
        return setAsking(s.id);
      }
      if (s.current) {
        if (session.state().userId !== userId) return; // someone else signed in meanwhile
        await session.logout(() => true);
        navigate("/login", { replace: true });
      } else {
        await load();
      }
    });
  };

  return (
    <Block title="Devices">
      <p className="hint">Browsers and apps that are signed in to your account.</p>
      <Alert error={error} />
      {list && (
        <ul className="device-list">
          {list.map((s) => (
            <li key={s.id}>
              <div>
                <strong>{s.deviceName}</strong>
                {s.current && <span className="badge">This device</span>}
                <span className="hint">
                  Signed in {new Date(s.createdAt).toLocaleDateString()}. Last active{" "}
                  {new Date(s.lastSeenAt).toLocaleDateString()}.
                </span>
              </div>
              {asking !== s.id && (
                <button type="button" className="btn btn-small" aria-label={`Revoke ${s.deviceName}`} onClick={() => revoke(s)}>
                  Revoke
                </button>
              )}
              {asking === s.id && (
                <ReauthForm
                  label={`Sign out ${s.deviceName}`}
                  onCancel={() => setAsking(null)}
                  action={async (auth) => {
                    await session.api.revokeNewerSession(s.id, auth);
                    setAsking(null);
                    await load();
                  }}
                >
                  <p className="hint">This device signed in after the one you are using, so signing it out takes your master password.</p>
                </ReauthForm>
              )}
            </li>
          ))}
        </ul>
      )}
      {list && more && (
        <button type="button" className="btn btn-small" disabled={busy} onClick={() => void showMore()}>
          Show more devices
        </button>
      )}
    </Block>
  );
}

// ---- key fingerprint ----

/** Shown while the account's signing key is someone else's (security review 2026-12-25, ninth round). */
function ForeignSignKey() {
  const session = useSession();
  const account = useAccount();
  const [done, setDone] = useState(false);
  if (done) return <p role="status">Your signing key was replaced, and your other devices were signed out.</p>;
  if (!account?.signKeyNotOurs()) return null;
  return (
    <>
      <p className="form-error" role="alert">
        The signing key on your account isn&apos;t yours. Someone may have had access to one of your devices.
        Don&apos;t save anything in a team, and replace the key: until then you can&apos;t change teams either.
      </p>
      <ReauthForm
        label="Replace signing key"
        action={async (auth, accountKey) => {
          await session.replaceSignKey(auth, accountKey);
          setDone(true);
        }}
      >
        <p className="hint">This also signs out your other devices.</p>
      </ReauthForm>
    </>
  );
}

/** The fingerprint of this user's public key, which an admin compares before confirming them into a team. */
export function SecuritySection() {
  const account = useAccount();
  const [fp, setFp] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    account?.myFingerprint().then(
      (f) => live && setFp(f),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [account]);
  return (
    <Block title="Security">
      <ForeignSignKey />
      <span className="label">Your key fingerprint</span>
      {failed ? (
        <Alert error="Couldn't show your key fingerprint. Reload the page and try again." />
      ) : (
        <p>
          <code className="mono fingerprint">{fp ?? "…"}</code>
        </p>
      )}
      <p className="hint">
        When a team admin confirms you, they ask you to read out parts of this code, or you check a safety number
        together. Do that over a call or in person: when it matches, nobody else can read the team&apos;s items in your
        place.
      </p>
    </Block>
  );
}

// ---- delete account ----

const UNOPENED = Symbol("a team that doesn't open");

/**
 * The team that blocks an account delete (`409 last_admin`): one this user administers alone that
 * still has other members. Null when it can't be told (offline, or the list changed).
 */
async function lastAdminTeam(session: ReturnType<typeof useSession>): Promise<string | typeof UNOPENED | null> {
  const account = session.account;
  const me = session.state().userId;
  if (!account) return null;
  // First one that doesn't open: nothing else in the app says it is there.
  if ((await account.teamsThatDontOpen().catch(() => [])).some((t) => t.way === "delete" && (t.memberCount ?? 0) > 1)) return UNOPENED;
  const mine = account.teams().filter((t) => t.role === "admin" && t.memberCount > 1);
  for (const t of mine) {
    try {
      const { members } = await account.members(t.id);
      if (!members.some((m) => m.userId !== me && m.role === "admin" && m.status === "confirmed")) return shownName(t);
    } catch {
      // Unknown: try the next team, and fall back to the first one below.
    }
  }
  return mine[0] ? shownName(mine[0]) : null;
}

export function DeleteSection({ email, twoFactorEnabled }: { email: string | null; twoFactorEnabled: boolean }) {
  const session = useSession();
  const navigate = useNavigate();
  const [typed, setTyped] = useState("");
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const { busy, error, run } = useAction();
  const id = useId();
  const showCode = twoFactorEnabled || needCode;
  const ok = email !== null && typed.trim() === email && pw !== "" && (!showCode || code !== "");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ok) return;
    let clean = true;
    const done = await run(async () => {
      const { authKey, accountKey } = await session.confirmPassword(pw);
      accountKey.fill(0);
      // Capture who to wipe and stop the sync loop before the server forgets this account.
      const userId = session.pauseBackground();
      try {
        await session.api.deleteAccount({ authKey, ...(showCode ? { totpCode: code.trim() } : {}) });
      } catch (err) {
        session.resumeBackground();
        if (err instanceof ApiError && err.code === "totp_required") setNeedCode(true);
        if (err instanceof ApiError && err.code === "last_admin") {
          const team = await lastAdminTeam(session);
          throw new Error(
            team === UNOPENED
              ? "You're the only admin of a team that doesn't open and has other members. Go to Teams: you can delete it under \"Teams that don't open\". Then try again."
              : team
              ? `Make someone else an admin of ${team} or delete the team first.`
              : "Make someone else an admin of your teams or delete them first.",
            { cause: err },
          );
        }
        throw err;
      }
      setPw("");
      clean = await session.wipeLocal(userId);
    });
    if (done) {
      const notice =
        "Your account was deleted." +
        (clean ? "" : " Some local data could not be removed. Clear site data for this site in your browser.");
      navigate("/login", { replace: true, state: { notice } });
    }
  };

  return (
    <Block title="Delete account">
      <p className="notice notice-danger">
        This permanently deletes your account and every item in it from the server and this device. It can&apos;t be
        undone. Export your vault first if you want a copy. The activity log of teams you were in still shows your
        email next to what you did there for up to 90 days.
      </p>
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor={`${id}-email`}>Type your email address to confirm</label>
          <input
            id={`${id}-email`}
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
          {email && <p className="hint">That is {email}.</p>}
        </div>
        <MasterPasswordField value={pw} onChange={setPw} />
        {showCode && (
          <div className="field">
            <label htmlFor={`${id}-code`}>Code from your authenticator app</label>
            <input
              id={`${id}-code`}
              className="mono code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={10}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
            />
          </div>
        )}
        <Alert error={error} />
        <button type="submit" className="btn btn-danger" disabled={!ok || busy}>
          {busy ? "Deleting…" : "Delete account permanently"}
        </button>
      </form>
    </Block>
  );
}
