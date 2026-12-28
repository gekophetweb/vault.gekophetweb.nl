import { useEffect, useState } from "react";
import { send } from "../../src/messages";
import { APP_VERSION } from "../../src/version";
import { Restart, needsRestart } from "./components/Restart";
import { Main } from "./screens/Main";
import { Settings } from "./screens/Settings";
import { SignIn } from "./screens/SignIn";
import { Unlock } from "./screens/Unlock";
import { VaultSettings } from "./screens/VaultSettings";
import { usePopupState } from "./usePopupState";

/** At most this often: each one rewrites the lock deadline. */
const ACTIVITY_EVERY_MS = 10_000;

export function App({ version = APP_VERSION }: { version?: string }) {
  return needsRestart(version) ? <Restart version={version} /> : <Screens version={version} />;
}

function Screens({ version }: { version: string }) {
  const { state, failed, refresh } = usePopupState();
  const [view, setView] = useState<"main" | "settings" | { vault: string }>("main");
  const phase = state?.phase;
  // The user's own input is what keeps the vault open (reads the popup makes by itself don't, see PASSIVE_REQUESTS).
  useEffect(() => {
    if (phase !== "unlocked") return;
    let last = 0;
    const used = () => {
      const now = Date.now();
      if (now - last < ACTIVITY_EVERY_MS) return;
      last = now;
      void send({ type: "activity" }).catch(() => undefined);
    };
    window.addEventListener("keydown", used, true);
    window.addEventListener("pointerdown", used, true);
    return () => {
      window.removeEventListener("keydown", used, true);
      window.removeEventListener("pointerdown", used, true);
    };
  }, [phase]);
  // A lock (auto-lock, sign-out) ends the settings view: unlocking again lands on the main screen.
  useEffect(() => {
    if (phase !== "unlocked") setView("main");
  }, [phase]);
  if (!state && failed) return <p role="alert" className="form-error">The extension did not answer. Close this popup and open it again.</p>;
  // Before anything else of the state is read: another version's may lack what the screens need.
  if (state && state.version !== version) return <Restart version={version} />;
  if (!state || state.phase === "loading") return null;
  if (state.phase === "anon") return <SignIn state={state} />;
  if (state.phase === "locked") return <Unlock state={state} />;
  if (view === "settings") return <Settings state={state} onBack={() => setView("main")} />;
  if (typeof view === "object") return <VaultSettings state={state} id={view.vault} onBack={() => setView("main")} />;
  return <Main state={state} onSettings={() => setView("settings")} onVaultSettings={(vault) => setView({ vault })} onStateChanged={refresh} />;
}
