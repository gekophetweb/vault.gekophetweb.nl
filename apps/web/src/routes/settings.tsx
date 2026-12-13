import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AUTO_LOCK_CHOICES, getAutoLockMinutes, setAutoLockMinutes } from "../session";
import { useRegions } from "../regions";
import { useSession, useSessionState } from "../session-context";
import { confirmLogout } from "./shared";
import {
  Block,
  DeleteSection,
  DevicesSection,
  PasswordSection,
  RecoveryKeySection,
  ReencryptSection,
  SecuritySection,
  TwoFactorSection,
  type AccountInfo,
} from "./settings-security";

const label = (m: number) => (m === 0 ? "Never" : m === 60 ? "After 1 hour" : `After ${m} minute${m === 1 ? "" : "s"}`);

/** Device settings and account security. */
export function SettingsPage() {
  const session = useSession();
  const { email } = useSessionState();
  const navigate = useNavigate();
  const [minutes, setMinutes] = useState(() => getAutoLockMinutes(localStorage));
  const [info, setInfo] = useState<AccountInfo | null>(null);
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(async () => {
    try {
      const a = await session.api.getAccount();
      setInfo({ email: a.email, twoFactorEnabled: a.twoFactorEnabled });
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [session]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="page">
      <h1>Settings</h1>
      <Block title="Auto-lock">
        <div className="setting">
          <div>
            <label htmlFor="autolock">Lock the vault when idle</label>
            <p className="hint">Applies to this browser. No pointer or keyboard activity counts as idle.</p>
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
      </Block>
      <PasswordSection twoFactorEnabled={info?.twoFactorEnabled ?? false} />
      <RecoveryKeySection twoFactorEnabled={info?.twoFactorEnabled ?? false} />
      <ReencryptSection twoFactorEnabled={info?.twoFactorEnabled ?? false} />
      <TwoFactorSection info={info} loadError={loadError} onChanged={load} />
      <SecuritySection />
      <DevicesSection />
      <Block title="Account">
        <div className="setting">
          <div>
            <span className="label">Signed in</span>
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
      </Block>
      <RegionSection />
      <DeleteSection email={email} twoFactorEnabled={info?.twoFactorEnabled ?? false} />
    </section>
  );
}

/** Where this account's data lives; only shown when the vault has more than one region. */
function RegionSection() {
  const regions = useRegions();
  if (!regions || regions.regions.length < 2) return null;
  const { name, origin } = regions.current;
  return (
    <Block title="Region">
      <p className="hint">
        Your data is stored in the {name} region ({new URL(origin).host}). Accounts are separate per region. To use another region,
        sign out and create an account there.
      </p>
    </Block>
  );
}
