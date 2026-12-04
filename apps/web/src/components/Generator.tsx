import { useId, useMemo, useState } from "react";
import {
  DEFAULT_PASSWORD_OPTIONS,
  generatePassphrase,
  generatePassword,
  passphraseEntropy,
  passwordEntropy,
  type PassphraseOptions,
  type PasswordOptions,
} from "@vault/core";

type Mode = "password" | "passphrase";

const DEFAULT_PHRASE: PassphraseOptions = { words: 5, separator: "-", capitalize: false, includeNumber: false };

function generate(mode: Mode, pw: PasswordOptions, phrase: PassphraseOptions) {
  try {
    return mode === "password"
      ? { value: generatePassword(pw), bits: passwordEntropy(pw), error: null }
      : { value: generatePassphrase(phrase), bits: passphraseEntropy(phrase), error: null };
  } catch (e) {
    return { value: "", bits: 0, error: e instanceof Error ? e.message : "Can't generate with these options" };
  }
}

/** Random passwords or EFF passphrases. A new value on every option change or "Regenerate". */
export function Generator({ onUse, initialMode = "password" }: { onUse: (value: string) => void; initialMode?: Mode }) {
  const id = useId();
  const [mode, setMode] = useState<Mode>(initialMode);
  const [pw, setPw] = useState<PasswordOptions>({ ...DEFAULT_PASSWORD_OPTIONS });
  const [phrase, setPhrase] = useState<PassphraseOptions>(DEFAULT_PHRASE);
  const [round, setRound] = useState(0);
  // `round` only forces a new value.
  const out = useMemo(() => generate(mode, pw, phrase), [mode, pw, phrase, round]);

  const toggle = (k: "upper" | "lower" | "digits" | "symbols" | "avoidAmbiguous", label: string) => (
    <label className="check">
      <input type="checkbox" checked={pw[k]} onChange={(e) => setPw({ ...pw, [k]: e.target.checked })} />
      {label}
    </label>
  );

  return (
    <div className="generator">
      <div className="segmented" role="radiogroup" aria-label="Kind">
        <label className={mode === "password" ? "on" : ""}>
          <input type="radio" name={`${id}-mode`} checked={mode === "password"} onChange={() => setMode("password")} />
          Random characters
        </label>
        <label className={mode === "passphrase" ? "on" : ""}>
          <input
            type="radio"
            name={`${id}-mode`}
            checked={mode === "passphrase"}
            onChange={() => setMode("passphrase")}
          />
          Passphrase
        </label>
      </div>

      <output className="generated" data-testid="generated" htmlFor={`${id}-opts`}>
        {out.value}
      </output>
      <p className="hint">{out.error ?? `About ${Math.round(out.bits)} bits of entropy`}</p>

      <fieldset className="gen-options" id={`${id}-opts`}>
        <legend className="sr-only">Options</legend>
        {mode === "password" ? (
          <>
            <label className="range">
              <span>
                Length <strong>{pw.length}</strong>
              </span>
              <input
                type="range"
                min={8}
                max={128}
                value={pw.length}
                onChange={(e) => setPw({ ...pw, length: Number(e.target.value) })}
              />
            </label>
            <div className="check-row">
              {toggle("upper", "A–Z")}
              {toggle("lower", "a–z")}
              {toggle("digits", "0–9")}
              {toggle("symbols", "Symbols")}
            </div>
            {toggle("avoidAmbiguous", "Skip look-alikes (0 O 1 l I)")}
            <label className="inline">
              At least
              <input
                type="number"
                min={0}
                max={10}
                value={pw.minPerSet}
                onChange={(e) => setPw({ ...pw, minPerSet: Math.max(0, Math.min(10, Number(e.target.value) || 0)) })}
              />
              of each kind
            </label>
          </>
        ) : (
          <>
            <label className="range">
              <span>
                Words <strong>{phrase.words}</strong>
              </span>
              <input
                type="range"
                min={3}
                max={10}
                value={phrase.words}
                onChange={(e) => setPhrase({ ...phrase, words: Number(e.target.value) })}
              />
            </label>
            <label className="inline">
              Separator
              <select value={phrase.separator} onChange={(e) => setPhrase({ ...phrase, separator: e.target.value })}>
                <option value="-">hyphen -</option>
                <option value=" ">space</option>
                <option value=".">period .</option>
                <option value="_">underscore _</option>
                <option value="">none</option>
              </select>
            </label>
            <div className="check-row">
              <label className="check">
                <input
                  type="checkbox"
                  checked={phrase.capitalize}
                  onChange={(e) => setPhrase({ ...phrase, capitalize: e.target.checked })}
                />
                Capitalize
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={phrase.includeNumber}
                  onChange={(e) => setPhrase({ ...phrase, includeNumber: e.target.checked })}
                />
                Add a number
              </label>
            </div>
          </>
        )}
      </fieldset>

      <div className="actions">
        <button type="button" className="btn" onClick={() => setRound(round + 1)}>
          Regenerate
        </button>
        <button type="button" className="btn btn-primary" disabled={!out.value} onClick={() => onUse(out.value)}>
          Use password
        </button>
      </div>
    </div>
  );
}
