import { useEffect, useState } from "react";
import { Main } from "./screens/Main";
import { Settings } from "./screens/Settings";
import { SignIn } from "./screens/SignIn";
import { Unlock } from "./screens/Unlock";
import { usePopupState } from "./usePopupState";

export function App() {
  const { state, failed, refresh } = usePopupState();
  const [view, setView] = useState<"main" | "settings">("main");
  const phase = state?.phase;
  // A lock (auto-lock, sign-out) ends the settings view: unlocking again lands on the main screen.
  useEffect(() => {
    if (phase !== "unlocked") setView("main");
  }, [phase]);
  if (!state && failed) return <p role="alert" className="form-error">The extension did not answer. Close this popup and open it again.</p>;
  if (!state || state.phase === "loading") return null;
  if (state.phase === "anon") return <SignIn state={state} />;
  if (state.phase === "locked") return <Unlock state={state} />;
  if (view === "settings") return <Settings state={state} onBack={() => setView("main")} />;
  return <Main state={state} onSettings={() => setView("settings")} onStateChanged={refresh} />;
}
