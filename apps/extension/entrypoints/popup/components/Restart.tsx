import { browser } from "wxt/browser";

/**
 * Whether the browser still runs another version than this popup. It reads the popup's files from disk each time, but
 * keeps the background (and the manifest) it loaded: new files in the folder of an unpacked extension give a new popup
 * with an old background, whose answers it can't read. "dev" is a build without a version (tests).
 * The manifest can also be new while the old service worker still runs, so App checks `PopupState.version` as well.
 */
export const needsRestart = (version: string): boolean => version !== "dev" && browser.runtime.getManifest().version !== version;

/** Shown instead of everything else then. Restarting locks the vault; changes that still have to be sent are kept. */
export function Restart({ version }: { version: string }) {
  return (
    <main className="screen">
      <h1>Vault was updated</h1>
      <p className="lead">Your browser still runs the old version. Restart Vault to use version {version}, then unlock your vault again.</p>
      <button type="button" className="btn btn-primary btn-wide" onClick={() => browser.runtime.reload()}>
        Restart Vault
      </button>
    </main>
  );
}
