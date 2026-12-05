import { send, type PopupState } from "../../../src/messages";
import { RegionLine } from "../components/RegionSelect";
import { SignOutButton } from "../components/SignOutButton";
import { AUTO_LOCK_CHOICES } from "../../../src/storage/stores";

declare const __APP_VERSION__: string;
const VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";

const label = (m: number) => (m === 0 ? "Never" : m === 60 ? "After 1 hour" : `After ${m} minute${m === 1 ? "" : "s"}`);

export function Settings({ state, onBack }: { state: PopupState; onBack: () => void }) {
  const quiet = (p: Promise<unknown>) => void p.catch(() => undefined);
  return (
    <main className="screen">
      <button type="button" className="link" onClick={onBack}>
        Back
      </button>
      <h1>Settings</h1>
      <div className="field">
        <label htmlFor="st-autolock">Lock the vault when idle</label>
        <select
          id="st-autolock"
          value={String(state.autoLockMinutes)}
          onChange={(e) => quiet(send({ type: "setAutoLock", minutes: Number(e.target.value) }))}
        >
          {AUTO_LOCK_CHOICES.map((m) => (
            <option key={m} value={m}>
              {label(m)}
            </option>
          ))}
        </select>
      </div>
      <button type="button" className="btn btn-wide" onClick={() => quiet(send({ type: "lock" }))}>
        Lock now
      </button>
      <SignOutButton className="btn btn-wide" />
      <RegionLine server={state.server} />
      <p className="alt">
        <a href={`${state.server}/vault`} target="_blank" rel="noreferrer">
          Open web vault
        </a>
      </p>
      <p className="alt">Version {VERSION}</p>
    </main>
  );
}
