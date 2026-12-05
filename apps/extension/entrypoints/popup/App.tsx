import { useState } from "react";
import { Main } from "./screens/Main";
import { Settings } from "./screens/Settings";
import { SignIn } from "./screens/SignIn";
import { Unlock } from "./screens/Unlock";
import { usePopupState } from "./usePopupState";

export function App() {
  const state = usePopupState();
  const [view, setView] = useState<"main" | "settings">("main");
  if (!state || state.phase === "loading") return null;
  if (state.phase === "anon") return <SignIn state={state} />;
  if (state.phase === "locked") return <Unlock state={state} />;
  if (view === "settings") return <Settings state={state} onBack={() => setView("main")} />;
  return <Main state={state} onSettings={() => setView("settings")} />;
}
