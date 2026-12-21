import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ClipboardGuard, setClipboardGuard } from "./clipboard";
import { installArgon2Worker } from "./crypto-worker";
import { IdbStorage } from "./idb-storage";
import { Session, rotateSignKeyFromEnv, signedRostersFromEnv } from "./session";
import "./styles.css";

installArgon2Worker();

const clipboard = new ClipboardGuard({ doc: document, win: window });
setClipboardGuard(clipboard);

const storage = new IdbStorage();
// Signed member lists: on (release B); only a build with VITE_SIGNED_ROSTERS=false turns them off.
const session = new Session({
  storage,
  local: localStorage,
  clipboard,
  signedRosters: signedRostersFromEnv(import.meta.env),
  rotateSignKey: rotateSignKeyFromEnv(import.meta.env),
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App session={session} storage={storage} />
  </StrictMode>,
);
