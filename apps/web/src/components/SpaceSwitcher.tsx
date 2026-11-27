import { ALL_SPACES, type SpaceView } from "../session-context";

/** Picks the space the vault shows: My vault, one confirmed team, or All items (every space). */
export function SpaceSwitcher({
  spaces,
  current,
  onSelect,
}: {
  spaces: readonly SpaceView[];
  current: string;
  onSelect: (spaceId: string) => void;
}) {
  return (
    <div className="space-switcher">
      <label htmlFor="space-switcher" className="label">
        Space
      </label>
      <select id="space-switcher" value={current} onChange={(e) => onSelect(e.target.value)}>
        {spaces.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
        <option value={ALL_SPACES}>All items</option>
      </select>
    </div>
  );
}
