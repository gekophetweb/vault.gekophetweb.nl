import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ClipboardGuard, setClipboardGuard } from "./clipboard";
import { installArgon2Worker } from "./crypto-worker";
import { IdbStorage } from "./idb-storage";
import { Session } from "./session";
import "./styles.css";

installArgon2Worker();

const clipboard = new ClipboardGuard({ doc: document, win: window });
setClipboardGuard(clipboard);

const storage = new IdbStorage();
const session = new Session({ storage, local: localStorage, clipboard });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App session={session} storage={storage} />
  </StrictMode>,
);
