import { useEffect, useState } from "react";
import { generateTotp, secondsRemaining, type TotpConfig } from "@vault/core";
import { CopyButton } from "./CopyButton";

/**
 * The live code with the seconds left, refreshed every second. The secret stays in JS memory: it
 * is never rendered or put in an attribute. `now` is injectable for tests.
 */
export function TotpCode({ config, now = Date.now }: { config: TotpConfig; now?: () => number }) {
  const { secret, algorithm, digits, period } = config;
  const [time, setTime] = useState(now);
  const [code, setCode] = useState<{ counter: number; value: string } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setTime(now()), 1000);
    return () => clearInterval(t);
  }, [now]);

  const counter = Math.floor(time / 1000 / period);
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

  if (failed) return <p className="form-error">This two-factor secret is not valid.</p>;
  const remaining = secondsRemaining(config, time);
  const current = code && code.counter === counter ? code.value : null;
  return (
    <div className={`totp ${remaining <= 5 ? "totp-ending" : ""}`}>
      <span className="totp-code" data-testid="totp-code">
        {current ?? "•".repeat(digits)}
      </span>
      <span className="totp-seconds" aria-label={`${remaining} seconds left`}>
        {remaining}s
      </span>
      <CopyButton label="Copy code" disabled={current === null} value={() => current ?? ""} />
    </div>
  );
}
