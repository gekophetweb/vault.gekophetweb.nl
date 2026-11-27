import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { AUTO_LOCK_CHOICES, getAutoLockMinutes, setAutoLockMinutes } from "../session";
import { useSession, useSessionState } from "../session-context";
import { confirmLogout } from "./shared";

const label = (m: number) => (m === 0 ? "Never" : m === 60 ? "After 1 hour" : `After ${m} minute${m === 1 ? "" : "s"}`);

/** Device settings. Account security (2FA, password change, sessions) arrives in a later task. */
export function SettingsPage() {
  const session = useSession();
  const { email } = useSessionState();
  const navigate = useNavigate();
  const [minutes, setMinutes] = useState(() => getAutoLockMinutes(localStorage));

  return (
    <section className="page">
      <h1>Settings</h1>
      <div className="setting">
        <div>
          <label htmlFor="autolock">Lock the vault when idle</label>
          <p className="hint">
            Applies to this browser. No pointer or keyboard activity counts as idle.
          </p>
        </div>
        <select
          id="autolock"
          value={minutes}
          onChange={(e) => {
            const m = Number(e.target.value);
            setAutoLockMinutes(localStorage, m);
            setMinutes(m);
          }}
        >
          {AUTO_LOCK_CHOICES.map((m) => (
            <option key={m} value={m}>
              {label(m)}
            </option>
          ))}
        </select>
      </div>
      <div className="setting">
        <div>
          <span className="label">Account</span>
          <p className="hint">Signed in as {email}.</p>
        </div>
        <button
          type="button"
          className="btn"
          onClick={async () => {
            if (await session.logout(confirmLogout)) navigate("/login", { replace: true });
          }}
        >
          Sign out
        </button>
      </div>
    </section>
  );
}
