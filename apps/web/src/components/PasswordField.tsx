import { useId, useState } from "react";
import { SecretInput } from "./SecretInput";
import { CopyButton } from "./CopyButton";
import { Generator } from "./Generator";

/** An item's password: hidden by default, with show, copy and the generator. */
export function PasswordField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const id = useId();
  const [reveal, setReveal] = useState(false);
  const [generating, setGenerating] = useState(false);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="input-row">
        <SecretInput id={id} className="mono" value={value} onChange={onChange} reveal={reveal} autoComplete="new-password" />
        <button
          type="button"
          className="btn btn-quiet"
          aria-pressed={reveal}
          aria-label={reveal ? "Hide password" : "Show password"}
          onClick={() => setReveal(!reveal)}
        >
          {reveal ? "Hide" : "Show"}
        </button>
        <CopyButton label="Copy password" value={() => value} />
        <button
          type="button"
          className="btn btn-quiet"
          aria-expanded={generating}
          onClick={() => setGenerating(!generating)}
        >
          Generate
        </button>
      </div>
      {generating && (
        <Generator
          onUse={(v) => {
            onChange(v);
            setGenerating(false);
          }}
        />
      )}
    </div>
  );
}
