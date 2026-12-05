import { useState } from "react";
import { browser } from "wxt/browser";
import { send, type PopupState } from "../../../src/messages";
import { describeError } from "../errors";
import { currentRegion, useRegions } from "../useRegions";

/**
 * "Region" on the sign-in screen: picking one asks the browser for access to that region's address
 * (the click is the user gesture), then points the extension at it. Accounts are separate per
 * region. Hidden without a list of two or more regions that holds the current server.
 */
export function RegionSelect({ state, disabled = false }: { state: PopupState; disabled?: boolean }) {
  const info = useRegions(state.server);
  const current = currentRegion(info, state.server);
  const [error, setError] = useState<string | null>(null);
  if (!info || !current) return null;

  const pick = async (id: string) => {
    const to = info.regions.find((r) => r.id === id);
    if (!to || to.id === current.id) return;
    setError(null);
    try {
      // First await in the change handler: the permission prompt needs the user gesture.
      const ok = await browser.permissions.request({ origins: [`${to.origin}/*`] });
      if (!ok) {
        setError("The browser did not give the extension access to that address.");
        return;
      }
      await send({ type: "setServer", origin: to.origin });
    } catch (err) {
      setError(describeError(err));
    }
  };

  return (
    <div className="field">
      <label htmlFor="si-region">Region</label>
      {/* Controlled by the state's server: a refused or failed switch shows the current region again. */}
      <select id="si-region" value={current.id} disabled={disabled} onChange={(e) => void pick(e.target.value)}>
        {info.regions.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** "Region: EU" where switching is not possible (signed in: sign out first). */
export function RegionLine({ server }: { server: string }) {
  const current = currentRegion(useRegions(server), server);
  return current ? <p className="hint">Region: {current.name}</p> : null;
}
