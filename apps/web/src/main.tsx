import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installArgon2Worker } from "./crypto-worker";
import { IdbStorage } from "./idb-storage";
import { Session } from "./session";
import "./styles.css";

installArgon2Worker();

const session = new Session({ storage: new IdbStorage(), local: localStorage });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App session={session} />
  </StrictMode>,
);
