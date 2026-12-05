import { useLayoutEffect, useRef, type InputHTMLAttributes } from "react";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "defaultValue" | "onChange" | "type"> & {
  value: string;
  onChange: (v: string) => void;
  reveal?: boolean;
};

/**
 * An input for secrets (passwords, TOTP secrets). React writes a controlled input's value into the
 * `value` attribute too, which puts the secret in the markup; this one is uncontrolled and sets only
 * the `.value` property. (Same as the web app's SecretInput.)
 */
export function SecretInput({ value, onChange, reveal = false, ...rest }: Props) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (ref.current && ref.current.value !== value) ref.current.value = value;
  }, [value]);
  return (
    <input
      {...rest}
      ref={ref}
      type={reveal ? "text" : "password"}
      autoComplete={rest.autoComplete ?? "off"}
      spellCheck={false}
      autoCapitalize="off"
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
