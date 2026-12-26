import { Link, useRouter } from "expo-router";
import { useEffect, useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, Switch, Text, View } from "react-native";
import type { AppearanceChoice, AutoLockChoice } from "../../src/platform/settings";
import { Button, ErrorText, Hint, LinkText } from "../../src/ui/components";
import { describeError } from "../../src/ui/errors";
import { useSession } from "../../src/ui/session-context";
import { SignOutButton } from "../../src/ui/SignOutButton";
import { SIZES, useTheme } from "../../src/ui/theme";
import { currentRegion, useRegions } from "../../src/ui/use-regions";
import { webAppUrl, type WebPage } from "../../src/ui/web-links";
import { VersionHint } from "../../src/ui/VersionHint";

// The choices of AutoLockChoice with their labels (settings.ts is not imported for its list: it pulls in @vault/core).
const AUTO_LOCK_OPTIONS: { value: AutoLockChoice; label: string }[] = [
  { value: "immediately", label: "Immediately" },
  { value: 1, label: "1 minute" },
  { value: 5, label: "5 minutes" },
  { value: 15, label: "15 minutes" },
  { value: 60, label: "1 hour" },
  { value: "never", label: "Never" },
];

const APPEARANCE_OPTIONS: { value: AppearanceChoice; label: string }[] = [
  { value: "system", label: "Same as phone" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const WEB_LINKS: { title: string; page: WebPage }[] = [
  { title: "Change password", page: "settings" },
  { title: "Import items", page: "import" },
  { title: "Export items", page: "export" },
  { title: "Manage teams", page: "teams" },
  { title: "Feedback and replies", page: "feedback" },
];

function Section({ title, children }: { title: string; children: ReactNode }) {
  const t = useTheme();
  return (
    <View style={{ gap: 10 }}>
      <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.h2, fontWeight: "600" }}>
        {title}
      </Text>
      {children}
    </View>
  );
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  const t = useTheme();
  return (
    <View style={{ gap: 2 }}>
      <Text style={{ color: t.ink2, fontSize: SIZES.small }}>{label}</Text>
      <Text selectable style={{ color: t.ink, fontSize: SIZES.text, ...(mono ? { fontFamily: "monospace" } : {}) }}>
        {value}
      </Text>
    </View>
  );
}

/** Choices as radio buttons; none is selected while `value` is null. */
function Choices<T extends string | number>({ label, options, value, onPick }: { label: string; options: { value: T; label: string }[]; value: T | null; onPick: (value: T) => Promise<void> }) {
  const t = useTheme();
  const [error, setError] = useState<string | null>(null);
  const pick = async (next: T) => {
    setError(null);
    try {
      await onPick(next);
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <View style={{ gap: 8 }}>
      <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {options.map((o) => {
          const on = o.value === value;
          return (
            <Pressable
              key={String(o.value)}
              accessibilityRole="radio"
              accessibilityLabel={o.label}
              accessibilityState={{ checked: on }}
              onPress={() => void pick(o.value)}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 14, borderRadius: SIZES.r, borderWidth: 1.5, borderColor: on ? t.accent : t.line, backgroundColor: on ? t.accentSoft : t.surface }}
            >
              <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: on ? "700" : "400" }}>{o.label}</Text>
            </Pressable>
          );
        })}
      </View>
      {error && <ErrorText>{error}</ErrorText>}
    </View>
  );
}

/** Light, dark or as the phone; it changes at once and stays on this phone. */
function AppearancePicker() {
  const { session, state } = useSession();
  return <Choices label="Appearance" options={APPEARANCE_OPTIONS} value={state.appearance} onPick={(c) => session.setAppearance(c)} />;
}

/** The auto-lock choices; the stored one is selected (5 minutes until one is set). */
function AutoLockPicker() {
  const { session } = useSession();
  const [choice, setChoice] = useState<AutoLockChoice | null>(null);

  useEffect(() => {
    let live = true;
    session.autoLockChoice().then(
      (c) => live && setChoice(c),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [session]);

  const pick = async (next: AutoLockChoice) => {
    await session.setAutoLock(next);
    setChoice(next);
  };
  return <Choices label="Auto-lock" options={AUTO_LOCK_OPTIONS} value={choice} onPick={pick} />;
}

/** Opt-in biometric unlock (class 3 only). Hidden when the phone has none, unless it is on (so it can be turned off). */
function BiometricSwitch() {
  const { session, state } = useSession();
  const t = useTheme();
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    session.biometricsAvailable().then(
      (a) => live && setAvailable(a),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [session]);

  const on = state.biometric !== "off";
  if (!available && !on) return null;

  const change = async (next: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await (next ? session.enableBiometrics() : session.disableBiometrics());
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 48 }}>
        <Text style={{ color: t.ink, fontSize: SIZES.text, flex: 1 }}>Unlock with biometrics</Text>
        <Switch accessibilityLabel="Unlock with biometrics" value={on} disabled={busy} onValueChange={(v) => void change(v)} />
      </View>
      {state.biometric === "password_required" && <Hint>Enter your master password to use it again (required every 14 days).</Hint>}
      {error && <ErrorText>{error}</ErrorText>}
    </View>
  );
}

/** The user's own key fingerprint, read-only (what a team admin compares before confirming them). */
function Fingerprint() {
  const { session } = useSession();
  const [fp, setFp] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    session.account()?.myFingerprint().then(
      (f) => live && setFp(f),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [session]);
  if (failed) return <ErrorText>Couldn't show your key fingerprint.</ErrorText>;
  return <Row label="Your key fingerprint" value={fp ?? "…"} mono />;
}

export default function SettingsScreen() {
  const { state, session } = useSession();
  const t = useTheme();
  const router = useRouter();
  const region = currentRegion(useRegions(session, state.server), state.server);
  const [linkError, setLinkError] = useState<string | null>(null);

  const open = (page: WebPage) => {
    setLinkError(null);
    Linking.openURL(webAppUrl(state.server, page)).catch(() => setLinkError("Could not open this page."));
  };

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 24 }}>
      <Section title="Account">
        <Row label="Signed in as" value={state.email ?? ""} />
        <Row label="Server" value={state.server} />
        {region && <Hint>{`Region: ${region.name}`}</Hint>}
        <Fingerprint />
      </Section>

      <Section title="Security">
        <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: "600" }}>Lock after</Text>
        <AutoLockPicker />
        <BiometricSwitch />
        <Button title="Lock" primary onPress={() => void session.lock()} />
      </Section>

      <Section title="Appearance">
        <AppearancePicker />
      </Section>

      <Section title="On the web">
        {WEB_LINKS.map((l) => (
          <LinkText key={l.page} title={l.title} onPress={() => open(l.page)} />
        ))}
        {linkError && <ErrorText>{linkError}</ErrorText>}
      </Section>

      <Section title="About">
        <Button title="Send feedback" onPress={() => router.push("/feedback")} />
        <VersionHint />
        <SignOutButton />
        {__DEV__ && (
          <Link href="/self-test">
            <Text style={{ color: t.accent }}>Crypto self-test</Text>
          </Link>
        )}
      </Section>
    </ScrollView>
  );
}
