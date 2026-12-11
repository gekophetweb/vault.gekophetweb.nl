import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ClipboardGuard, setClipboardGuard } from "./clipboard";
import { installArgon2Worker } from "./crypto-worker";
import { IdbStorage } from "./idb-storage";
import { Session, signedRostersFromEnv } from "./session";
import "./styles.css";

installArgon2Worker();

const clipboard = new ClipboardGuard({ doc: document, win: window });
setClipboardGuard(clipboard);

const storage = new IdbStorage();
// Signed member lists: off in release A; a build with VITE_SIGNED_ROSTERS=true turns them on (release B).
const session = new Session({
  storage,
  local: localStorage,
  clipboard,
  signedRosters: signedRostersFromEnv(import.meta.env),
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App session={session} storage={storage} />
  </StrictMode>,
);
