/** An eye button that shows or hides the secret in the input next to it. */
export function RevealToggle({ reveal, onToggle }: { reveal: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="btn btn-icon btn-quiet reveal-toggle"
      aria-pressed={reveal}
      aria-label={reveal ? "Hide password" : "Show password"}
      title={reveal ? "Hide password" : "Show password"}
      onClick={onToggle}
    >
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
        <circle cx="12" cy="12" r="3" />
        {reveal && <path d="M3 3l18 18" />}
      </svg>
    </button>
  );
}
