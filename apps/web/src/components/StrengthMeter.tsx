import { estimateStrength, type StrengthLabel } from "@vault/core";

const ORDER: StrengthLabel[] = ["weak", "fair", "strong", "very strong"];

export function strengthOk(pw: string): boolean {
  return ORDER.indexOf(estimateStrength(pw).label) >= ORDER.indexOf("fair");
}

/** Strength of a typed master password; it must reach "fair". */
export function StrengthMeter({ password }: { password: string }) {
  const { label, common } = estimateStrength(password);
  const level = password ? ORDER.indexOf(label) + 1 : 0;
  return (
    <div className="strength" data-level={level}>
      <div className="strength-bars" aria-hidden="true">
        {ORDER.map((l, i) => (
          <span key={l} className={i < level ? "on" : ""} />
        ))}
      </div>
      <span className="strength-label" aria-live="polite">
        {password ? `Strength: ${label}${common ? ". Common words and patterns are guessed first." : ""}` : "Use at least four random words, or a long mix of characters."}
      </span>
    </div>
  );
}
