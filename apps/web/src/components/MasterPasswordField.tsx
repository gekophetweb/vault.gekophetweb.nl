import { useId } from "react";
import { SecretInput } from "./SecretInput";

/** The master password, asked again before a sensitive action. */
export function MasterPasswordField({
  value,
  onChange,
  label = "Master password",
  hint,
}: {
  value: string;
  onChange: (v: string) => void;
  label?: string;
  hint?: string;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <SecretInput id={id} value={value} onChange={onChange} autoComplete="current-password" />
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}
