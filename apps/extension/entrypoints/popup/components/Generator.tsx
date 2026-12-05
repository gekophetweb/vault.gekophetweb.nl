import { useEffect, useId, useMemo, useRef, useState } from "react";
import { generatePassphrase, generatePassword, passphraseEntropy, passwordEntropy } from "@vault/core";
import { DEFAULT_GENERATOR_SETTINGS, local, type GeneratorSettings } from "../../../src/storage/stores";
import { CopyButton } from "./CopyButton";

function generate(s: GeneratorSettings) {
  try {
    return s.mode === "password"
      ? { value: generatePassword(s.password), bits: passwordEntropy(s.password), error: null }
      : { value: generatePassphrase(s.passphrase), bits: passphraseEntropy(s.passphrase), error: null };
  } catch (e) {
    return { value: "", bits: 0, error: e instanceof Error ? e.message : "Can't generate with these options" };
  }
}

/**
 * Random passwords or EFF passphrases. A new value on every option change or "Regenerate"; the last
 * options are remembered in `storage.local` (not secret, read and written here, no message).
 * `onUse` adds the "Use this password" button (when opened from the item form).
 */
export function Generator({ onUse }: { onUse?: (value: string) => void }) {
  const id = useId();
  const [settings, setSettings] = useState<GeneratorSettings | null>(null);
  const [round, setRound] = useState(0);
  const touched = useRef(false);

  useEffect(() => {
    let live = true;
    local.getGeneratorOptions().then(
      (s) => live && !touched.current && setSettings(s),
      () => live && !touched.current && setSettings(DEFAULT_GENERATOR_SETTINGS),
    );
    return () => {
      live = false;
    };
  }, []);

  // `round` only forces a new value.
  const out = useMemo(() => (settings ? generate(settings) : null), [settings, round]);
  if (!settings || !out) return <div className="generator" aria-busy="true" />;
  const { mode, password: pw, passphrase: phrase } = settings;

  const update = (next: GeneratorSettings) => {
    touched.current = true;
    setSettings(next);
    local.setGeneratorOptions(next).catch(() => undefined);
  };
  const setPw = (patch: Partial<GeneratorSettings["password"]>) => update({ ...settings, password: { ...pw, ...patch } });
  const setPhrase = (patch: Partial<GeneratorSettings["passphrase"]>) => update({ ...settings, passphrase: { ...phrase, ...patch } });

  const toggle = (k: "upper" | "lower" | "digits" | "symbols" | "avoidAmbiguous", label: string) => (
    <label className="check">
      <input type="checkbox" checked={pw[k]} onChange={(e) => setPw({ [k]: e.target.checked })} />
      {label}
    </label>
  );

  return (
    <div className="generator">
      <div className="segmented" role="radiogroup" aria-label="Kind">
        <label className={mode === "password" ? "on" : ""}>
          <input type="radio" name={`${id}-mode`} checked={mode === "password"} onChange={() => update({ ...settings, mode: "password" })} />
          Random characters
        </label>
        <label className={mode === "passphrase" ? "on" : ""}>
          <input type="radio" name={`${id}-mode`} checked={mode === "passphrase"} onChange={() => update({ ...settings, mode: "passphrase" })} />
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
              <input type="range" min={8} max={128} value={pw.length} onChange={(e) => setPw({ length: Number(e.target.value) })} />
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
                onChange={(e) => setPw({ minPerSet: Math.max(0, Math.min(10, Number(e.target.value) || 0)) })}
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
              <input type="range" min={3} max={10} value={phrase.words} onChange={(e) => setPhrase({ words: Number(e.target.value) })} />
            </label>
            <label className="inline">
              Separator
              <select value={phrase.separator} onChange={(e) => setPhrase({ separator: e.target.value })}>
                <option value="-">hyphen -</option>
                <option value=" ">space</option>
                <option value=".">period .</option>
                <option value="_">underscore _</option>
                <option value="">none</option>
              </select>
            </label>
            <div className="check-row">
              <label className="check">
                <input type="checkbox" checked={phrase.capitalize} onChange={(e) => setPhrase({ capitalize: e.target.checked })} />
                Capitalize
              </label>
              <label className="check">
                <input type="checkbox" checked={phrase.includeNumber} onChange={(e) => setPhrase({ includeNumber: e.target.checked })} />
                Add a number
              </label>
            </div>
          </>
        )}
      </fieldset>

      <div className="actions">
        <button type="button" className="btn btn-small" onClick={() => setRound(round + 1)}>
          Regenerate
        </button>
        <CopyButton label="Copy password" value={() => out.value} disabled={!out.value} />
        {onUse && (
          <button type="button" className="btn btn-small btn-primary" disabled={!out.value} onClick={() => onUse(out.value)}>
            Use this password
          </button>
        )}
      </div>
    </div>
  );
}
