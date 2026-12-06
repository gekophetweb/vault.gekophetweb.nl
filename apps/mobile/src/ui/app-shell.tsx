import { preventScreenCaptureAsync } from "expo-screen-capture";
import { useEffect, useState, type ReactNode } from "react";
import { AppState, Modal, StyleSheet, Text, View } from "react-native";
import type { MobileSession } from "../session";
import { Button, ErrorText } from "./components";
import { describeError } from "./errors";
import { SessionProvider, useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";

/**
 * Everything around the screens: the session for them, the app's lifecycle and touches for the
 * session's auto-lock (spec §8.1), no screenshots or recents preview (FLAG_SECURE, spec §8.9), and the
 * one-time biometric offer (spec §7.3).
 */
export function AppShell({ session, children }: { session: MobileSession; children: ReactNode }) {
  useEffect(() => {
    // FLAG_SECURE on the whole window, for as long as the app runs.
    preventScreenCaptureAsync().catch(() => undefined);
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      // "inactive" is iOS-only and a transition (and Android has none): no change for the session.
      if (s === "active" || s === "background") session.onAppState(s);
    });
    return () => sub.remove();
  }, [session]);

  return (
    <SessionProvider session={session}>
      <View style={styles.root} onTouchStart={() => session.touch()}>
        {children}
        <BiometricOffer />
      </View>
    </SessionProvider>
  );
}

function BiometricOffer() {
  const { state, session } = useSession();
  const t = useTheme();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const visible = state.phase === "unlocked" && state.offerBiometrics;

  const answer = async (turnOn: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await (turnOn ? session.enableBiometrics() : session.declineBiometricOffer());
    } catch (e) {
      setError(describeError(e));
    } finally {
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
