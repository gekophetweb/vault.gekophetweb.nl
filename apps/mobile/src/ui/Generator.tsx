import { useEffect, useRef, useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { LIMITS, SEPARATORS, clampTo, generate, withPassphrase, withPassword, type Generated } from "../generator";
import type { GeneratorSettings } from "../platform/settings";
import { Button } from "./components";
import { CopyButton } from "./CopyButton";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";

/** A small button of a stepper. */
function Step({ label, title, onPress, disabled }: { label: string; title: string; onPress: () => void; disabled: boolean }) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={{ minHeight: 44, minWidth: 48, alignItems: "center", justifyContent: "center", borderRadius: SIZES.rSmall, borderWidth: 1, borderColor: t.line, backgroundColor: t.surface, opacity: disabled ? 0.4 : 1 }}
    >
      <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>{title}</Text>
    </Pressable>
  );
}

/** A number with buttons to move it (a slider is a native module the app does not carry). */
function Stepper({
  text,
  value,
  range,
  down,
  up,
  onChange,
}: {
  text: string;
  value: number;
  range: { min: number; max: number };
  down: { label: string; by: number }[];
  up: { label: string; by: number }[];
  onChange: (n: number) => void;
}) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <Text style={{ color: t.ink, fontSize: SIZES.text, flex: 1, minWidth: 120 }}>{text}</Text>
      {down.map((s) => (
        <Step key={s.label} label={s.label} title={`−${s.by}`} disabled={value <= range.min} onPress={() => onChange(clampTo(value - s.by, range))} />
      ))}
      {up.map((s) => (
        <Step key={s.label} label={s.label} title={`+${s.by}`} disabled={value >= range.max} onPress={() => onChange(clampTo(value + s.by, range))} />
      ))}
    </View>
  );
}

function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 44 }}>
      <Text style={{ color: t.ink, fontSize: SIZES.text }}>{label}</Text>
      <Switch accessibilityLabel={label} value={value} onValueChange={onChange} />
    </View>
  );
}

/** One of a few choices, as chips (radio buttons). */
function Chips<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  const t = useTheme();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityLabel={o.label}
            accessibilityState={{ checked: on }}
            onPress={() => onChange(o.value)}
            style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 14, borderRadius: SIZES.r, borderWidth: 1.5, borderColor: on ? t.accent : t.line, backgroundColor: on ? t.accentSoft : t.surface }}
          >
            <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: on ? "700" : "400" }}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * Random passwords or EFF passphrases, the same options as the extension's generator. A new value on every
 * option change or "Regenerate"; the last options are remembered in the app's settings. The value lives only in
 * this component's state: it is gone when the component unmounts. `onUse` adds "Use this password" (the sheet
 * opened from the item form).
 */
export function Generator({ onUse }: { onUse?: (value: string) => void }) {
  const { session } = useSession();
  const t = useTheme();
  // The options and the value made with them, set together: a new value is made where the options change or
  // Regenerate is pressed, never derived while rendering (the React Compiler would keep a derived value as long as
  // the options stay the same, so Regenerate would show the same value again).
  const [shown, setShown] = useState<{ settings: GeneratorSettings; out: Generated } | null>(null);
  const touched = useRef(false);

  useEffect(() => {
    let live = true;
    session.generatorSettings().then(
      (s) => live && !touched.current && setShown({ settings: s, out: generate(s) }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [session]);

  if (!shown) return <View accessibilityState={{ busy: true }} style={{ minHeight: 120 }} />;
  const { settings, out } = shown;
  const { mode, password: pw, passphrase: phrase } = settings;

  const update = (next: GeneratorSettings) => {
    touched.current = true;
    setShown({ settings: next, out: generate(next) });
    session.saveGeneratorSettings(next).catch(() => undefined);
  };
  const setPw = (patch: Partial<GeneratorSettings["password"]>) => update(withPassword(settings, patch));
  const setPhrase = (patch: Partial<GeneratorSettings["passphrase"]>) => update(withPassphrase(settings, patch));

  return (
    <View style={{ gap: 14 }}>
      <Chips
        label="Kind"
        value={mode}
        options={[
          { value: "password", label: "Random characters" },
          { value: "passphrase", label: "Passphrase" },
        ]}
        onChange={(m) => update({ ...settings, mode: m })}
      />

      <View style={{ backgroundColor: t.surface, borderColor: t.line, borderWidth: 1, borderRadius: SIZES.r, padding: 14 }}>
        {/* Not selectable: a long-press copy would bypass the clipboard guard (marked sensitive, cleared after 30 s). */}
        <Text testID="generated" selectable={false} style={{ color: t.ink, fontFamily: "monospace", fontSize: SIZES.h2 }}>
          {out.value}
        </Text>
      </View>
      <Text style={{ color: t.ink2, fontSize: SIZES.small }}>{out.error ?? `About ${Math.round(out.bits)} bits of entropy`}</Text>

      {mode === "password" ? (
        <View style={{ gap: 10 }}>
          <Stepper
            text={`Length ${pw.length}`}
            value={pw.length}
            range={LIMITS.length}
            down={[
              { label: "Shorter by 10", by: 10 },
              { label: "Shorter by 1", by: 1 },
            ]}
            up={[
              { label: "Longer by 1", by: 1 },
              { label: "Longer by 10", by: 10 },
            ]}
            onChange={(length) => setPw({ length })}
          />
          <Toggle label="A–Z" value={pw.upper} onChange={(upper) => setPw({ upper })} />
          <Toggle label="a–z" value={pw.lower} onChange={(lower) => setPw({ lower })} />
          <Toggle label="0–9" value={pw.digits} onChange={(digits) => setPw({ digits })} />
          <Toggle label="Symbols" value={pw.symbols} onChange={(symbols) => setPw({ symbols })} />
          <Toggle label="Skip look-alikes (0 O 1 l I)" value={pw.avoidAmbiguous} onChange={(avoidAmbiguous) => setPw({ avoidAmbiguous })} />
          <Stepper
            text={`At least ${pw.minPerSet} of each kind`}
            value={pw.minPerSet}
            range={LIMITS.minPerSet}
            down={[{ label: "Fewer of each kind", by: 1 }]}
            up={[{ label: "More of each kind", by: 1 }]}
            onChange={(minPerSet) => setPw({ minPerSet })}
          />
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <Stepper
            text={`Words ${phrase.words}`}
            value={phrase.words}
            range={LIMITS.words}
            down={[{ label: "Fewer words", by: 1 }]}
            up={[{ label: "More words", by: 1 }]}
            onChange={(words) => setPhrase({ words })}
          />
          <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: "600" }}>Separator</Text>
          <Chips label="Separator" value={phrase.separator} options={SEPARATORS.map((s) => ({ value: s.value, label: s.label }))} onChange={(separator) => setPhrase({ separator })} />
          <Toggle label="Capitalize" value={phrase.capitalize} onChange={(capitalize) => setPhrase({ capitalize })} />
          <Toggle label="Add a number" value={phrase.includeNumber} onChange={(includeNumber) => setPhrase({ includeNumber })} />
        </View>
      )}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Button title="Regenerate" onPress={() => setShown({ settings, out: generate(settings) })} />
        <CopyButton label="Copy password" value={() => out.value} secret disabled={!out.value} />
      </View>
      {onUse && <Button title="Use this password" primary disabled={!out.value} onPress={() => onUse(out.value)} />}
    </View>
  );
}
