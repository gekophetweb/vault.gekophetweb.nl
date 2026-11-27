import { useEffect, useState } from "react";
import { generateTotp, secondsRemaining, type TotpConfig } from "@vault/core";
import { CopyButton } from "./CopyButton";

const R = 15;
const C = 2 * Math.PI * R;

/**
 * The live code with a countdown ring and a copy button. The secret stays in JS memory: it is
 * never rendered, never put in an attribute, a key or a data-* value.
 */
export function TotpCode({ config }: { config: TotpConfig }) {
  const { secret, algorithm, digits, period } = config;
  const [now, setNow] = useState(() => Date.now());
  const [code, setCode] = useState<{ counter: number; value: string } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const counter = Math.floor(now / 1000 / period);
  useEffect(() => {
    let live = true;
    generateTotp({ secret, algorithm, digits, period }, counter * period * 1000).then(
      (value) => {
        if (live) {
          setCode({ counter, value });
          setFailed(false);
        }
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [secret, algorithm, digits, period, counter]);

  if (failed) return <p className="field-error">This two-factor secret is not valid.</p>;
  const remaining = secondsRemaining(config, now);
  const current = code && code.counter === counter ? code.value : null;
  const ending = remaining <= 5;
  return (
    <div className={`totp ${ending ? "totp-ending" : ""}`}>
      <svg className="totp-ring" viewBox="0 0 36 36" aria-hidden="true">
        <circle className="totp-ring-track" cx="18" cy="18" r={R} />
        <circle
          className="totp-ring-fill"
          cx="18"
          cy="18"
          r={R}
          strokeDasharray={C}
          strokeDashoffset={C * (1 - remaining / period)}
          transform="rotate(-90 18 18)"
        />
      </svg>
      <span className="totp-seconds" aria-label={`${remaining} seconds left`}>
        {remaining}
      </span>
      <span className="totp-code" aria-live="off" data-testid="totp-code">
        {current ?? "•".repeat(digits)}
      </span>
      <CopyButton label="Copy code" value={() => current ?? ""} />
    </div>
  );
}
