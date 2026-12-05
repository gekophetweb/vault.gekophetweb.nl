import { useLocation } from "react-router-dom";
import { goToOrigin, useRegions } from "../regions";

/**
 * "Region" on the sign-in pages: picking another region opens the same page on that region's own
 * address. Accounts are separate per region, so nothing typed here goes along. Hidden with fewer
 * than two regions or when the list cannot be fetched.
 */
export function RegionPicker({ storageNote = false }: { storageNote?: boolean }) {
  const regions = useRegions();
  const { pathname } = useLocation();
  if (!regions || regions.regions.length < 2) return null;
  const { current } = regions;
  return (
    <div className="field region-picker">
      <label htmlFor="region">Region</label>
      <select
        id="region"
        value={current.id}
        onChange={(e) => {
          const to = regions.regions.find((r) => r.id === e.target.value);
          if (to && to.id !== current.id) goToOrigin(to.origin + pathname);
        }}
      >
        {regions.regions.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
      {storageNote && <p className="hint">Your vault is stored in the {current.name} region.</p>}
    </div>
  );
}

/** "Region: EU" where switching is not possible (the user already has an account here). */
export function RegionLine() {
  const regions = useRegions();
  if (!regions || regions.regions.length < 2) return null;
  return <p className="hint">Region: {regions.current.name}</p>;
}
