import { useEffect, useRef, useState, type ReactNode } from "react";
import { AppState, Modal, StyleSheet, Text, View } from "react-native";
import type { ClipboardGuard } from "../platform/clipboard";
import type { MobileSession } from "../session";
import { ClipboardProvider } from "./clipboard-context";
import { Button, ErrorText } from "./components";
import { describeError } from "./errors";
import { SessionProvider, useSession } from "./session-context";
import { SIZES, useAppearance, useTheme } from "./theme";

/**
 * Everything around the screens: the session for them, the app's lifecycle and touches for the
 * session's auto-lock (spec §8.1), and the
 * one-time biometric offer (spec §7.3).
 */
export function AppShell({ session, guard, children }: { session: MobileSession; guard: ClipboardGuard; children: ReactNode }) {
  // FLAG_SECURE is set natively in MainActivity.onCreate (plugins/with-flag-secure.js), and RN's Modal copies it to
  // its own windows. There is no runtime call: expo-screen-capture is not shipped (see app.config.ts).
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      // "inactive" is iOS-only and a transition (and Android has none): no change for the session.
      if (s === "active" || s === "background") session.onAppState(s);
      // A copied secret whose 30 s ran out while the app was away goes now (spec §8.10).
      if (s === "active") guard.onForeground().catch(() => undefined);
      // In the background the clipboard cannot be read: a clear that is being retried stops until the app is back.
      if (s === "background") guard.onBackground();
    });
    return () => sub.remove();
  }, [session, guard]);

  // Locking or signing out takes a copied secret off the clipboard (if it is still ours).
  useEffect(() => {
    let was = session.state().phase;
    return session.subscribe(() => {
      const now = session.state().phase;
      if (was === "unlocked" && now !== "unlocked") guard.clearNow().catch(() => undefined);
      was = now;
    });
  }, [session, guard]);

  return (
    <SessionProvider session={session}>
      <ClipboardProvider guard={guard}>
        <ChosenAppearance />
        <View style={styles.root} onTouchStart={() => session.touch()}>
          {children}
          <BiometricOffer />
        </View>
      </ClipboardProvider>
    </SessionProvider>
  );
}

function ChosenAppearance() {
  useAppearance(useSession().state.appearance);
  return null;
}

function BiometricOffer() {
  const { state, session } = useSession();
  const t = useTheme();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const visible = state.phase === "unlocked" && state.offerBiometrics;

  // A reopened offer starts clean.
  useEffect(() => {
    if (visible) setError(null);
  }, [visible]);

  const answer = async (turnOn: boolean) => {
    // The back button, or a second tap in the same tick, while the first answer is still running.
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      await (turnOn ? session.enableBiometrics() : session.declineBiometricOffer());
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={() => void answer(false)}>
      <View style={styles.backdrop}>
        <View style={[styles.card, { backgroundColor: t.surface }]}>
          <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.h2, fontWeight: "600" }}>
            Unlock with your fingerprint?
          </Text>
          <Text style={{ color: t.ink2, fontSize: SIZES.text }}>
            Use a fingerprint instead of typing your master password. You can turn it off in settings. Your master password is still
            needed every 14 days.
          </Text>
          {error && <ErrorText>{error}</ErrorText>}
          <Button title="Turn on" primary busy={busy} onPress={() => void answer(true)} />
          <Button title="Not now" disabled={busy} onPress={() => void answer(false)} />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  backdrop: { flex: 1, justifyContent: "center", padding: 24, backgroundColor: "rgba(0,0,0,0.5)" },
  card: { borderRadius: SIZES.rLarge, padding: 20, gap: 12 },
});
