import { useEffect, useId, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import { ASK_SIZES, type CheckSession } from "@vault/vault-client";
import { describeError } from "../errors";

/**
 * The safety-number check with one other person (design §5.4). Shows this device's 12 groups of digits (for
 * the other person to read, or scan as the QR code) and asks for the few groups the other person reads out.
 * Passing is only by typing the right digits: there is no "they match" button. A miss asks for more groups.
 * The own number and the inputs are two steps, never on screen together, so the digits can't be copied from it.
 * `admin`: the admin's side of a confirm, which says what to do when even all 12 groups don't match.
 */
export function SafetyCheck({
  session,
  otherName,
  admin = false,
  onPassed,
}: {
  session: CheckSession;
  otherName: string;
  admin?: boolean;
  onPassed: () => void;
}) {
  const id = useId();
  const [ask, setAsk] = useState<readonly number[]>(() => [...session.ask]);
  const [typed, setTyped] = useState<string[]>(() => session.ask.map(() => ""));
  const [missed, setMissed] = useState(false);
  const [passed, setPassed] = useState(false);
  // "read": this device's number is shown for the other person; "type": the inputs for theirs, without it.
  const [step, setStep] = useState<"read" | "type">("read");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    QRCode.toString(session.qr, { type: "svg", margin: 2, errorCorrectionLevel: "M", color: { dark: "#000000", light: "#ffffff" } }).then(
      (svg) => live && setQr(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [session]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || passed || typed.some((t) => !t.trim())) return;
    setBusy(true);
    setError(null);
    try {
      const ok = await session.submit(typed.map((t) => t.replace(/\s/g, "")));
      if (ok) {
        setPassed(true);
        onPassed();
      } else {
        setMissed(true);
        setAsk([...session.ask]);
        setTyped(session.ask.map(() => ""));
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  // This device's own number is never on screen next to the inputs: the groups typed must come from the other
  // person, not be copied from this screen (design §2: no check that can be clicked through).
  const showNumber = passed || step === "read";

  return (
    <form onSubmit={submit} noValidate>
      <p>
        Checking the number with {otherName} makes sure nobody sits between the two of you. Do it over a call or in person.
      </p>
      {showNumber && (
        <>
          <p className="hint">Read them your code:</p>
          <ol className="mono fingerprint" aria-label={`Your code for ${otherName}`}>
            {session.groups.map((g, i) => (
              <li key={i}>{g}</li>
            ))}
          </ol>
          {qr && <img src={qr} width={160} height={160} alt="QR code of this number, for the other person's phone to scan" />}
        </>
      )}
      {passed ? (
        <p className="notice" role="status">
          Checked: the number matches.
        </p>
      ) : step === "read" ? (
        <button type="button" className="btn" onClick={() => setStep("type")}>
          Next: type their groups
        </button>
      ) : (
        <>
          <p className="hint">Ask {otherName} to read you these groups of their code, and type them:</p>
          {ask.map((g, i) => (
            <div className="field" key={g}>
              <label htmlFor={`${id}-${g}`}>Group {g + 1}</label>
              <input
                id={`${id}-${g}`}
                className="mono"
                inputMode="numeric"
                autoComplete="off"
                maxLength={5}
                value={typed[i] ?? ""}
                onChange={(e) => setTyped((t) => t.map((v, j) => (j === i ? e.target.value : v)))}
              />
            </div>
          ))}
          {missed && (
            <p className="form-error" role="alert">
              Those digits don&apos;t match. Ask again — you&apos;ll be asked for more groups.
            </p>
          )}
          {missed && admin && ask.length === ASK_SIZES[ASK_SIZES.length - 1] && (
            <p className="notice notice-warn">If they still don&apos;t match, don&apos;t confirm: remove them and invite them again.</p>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn" disabled={busy || typed.some((t) => !t.trim())}>
            Check
          </button>
          <button
            type="button"
            className="btn btn-quiet"
            disabled={busy}
            onClick={() => {
              setTyped(ask.map(() => ""));
              setStep("read");
            }}
          >
            Show my number again
          </button>
        </>
      )}
    </form>
  );
}
