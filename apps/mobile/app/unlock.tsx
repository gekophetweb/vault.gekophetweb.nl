import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { Button, ErrorText, Field, Heading, Hint, Notice, Screen } from "../src/ui/components";
import { describeError } from "../src/ui/errors";
import { useSession } from "../src/ui/session-context";
import { currentRegion, useRegions } from "../src/ui/use-regions";

export default function UnlockScreen() {
  const { state, session } = useSession();
  const { biometric, email, notice, server } = state;
  const region = currentRegion(useRegions(session, server), server);
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [usePassword, setUsePassword] = useState(false);
  const prompted = useRef(false);
  // A ref, not `busy`: the button and onSubmitEditing can fire in the same tick, before a re-render.
  const working = useRef(false);

  const withBiometrics = biometric === "on";
  const showPassword = !withBiometrics || usePassword;

  const promptBiometrics = async () => {
    setError(null);
    try {
      await session.unlockWithBiometrics();
    } catch (e) {
      setError(describeError(e));
    }
  };

  // The prompt opens by itself, once per visit to this screen: a cancelled prompt does not reopen it.
  useEffect(() => {
    if (!withBiometrics || prompted.current) return;
    prompted.current = true;
    void promptBiometrics();
  }, [withBiometrics]);

  const submit = async () => {
    if (working.current) return;
    if (pw === "") {
      setError("Enter your master password");
      return;
    }
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      await session.unlock(pw);
      setPw("");
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Heading>Unlock your vault</Heading>
      {email && <Hint>{email}</Hint>}
      {region && <Hint>{`Region: ${region.name}`}</Hint>}
      {notice && <Notice>{notice}</Notice>}
      {biometric === "password_required" && <Hint>Enter your master password (required every 14 days)</Hint>}
      {withBiometrics && <Button title="Unlock with fingerprint" primary={!showPassword} disabled={busy} onPress={() => void promptBiometrics()} />}
      {withBiometrics && !usePassword && <Button title="Use master password" onPress={() => setUsePassword(true)} />}
      {showPassword && (
        <>
          <Field
            label="Master password"
            secureTextEntry
            autoComplete="current-password"
            textContentType="password"
            autoFocus={usePassword}
            value={pw}
            onChangeText={setPw}
            onSubmitEditing={() => void submit()}
          />
          {error && <ErrorText>{error}</ErrorText>}
          <Button title="Unlock" primary busy={busy} onPress={() => void submit()} />
        </>
      )}
      {!showPassword && error && <ErrorText>{error}</ErrorText>}
      <SignOut />
    </Screen>
  );
}

type SignOutPhase = { kind: "idle" } | { kind: "busy" } | { kind: "ask"; pending: number } | { kind: "error"; text: string };

/**
 * Leaving the lock screen without the master password (a forgotten one): signs out, which wipes this
 * phone's copy. Asks first when changes have not synced yet, as the extension does.
 */
function SignOut() {
  const { session } = useSession();
  const [phase, setPhase] = useState<SignOutPhase>({ kind: "idle" });
  const working = useRef(false);

  const signOut = async () => {
    if (working.current) return;
    working.current = true;
    setPhase({ kind: "busy" });
    try {
      await session.signOut();
      setPhase({ kind: "idle" });
    } catch (e) {
      setPhase({ kind: "error", text: describeError(e) });
    } finally {
      working.current = false;
    }
  };

  const start = async () => {
    if (working.current) return;
    working.current = true;
    setPhase({ kind: "busy" });
    try {
      const pending = await session.pendingCount();
      working.current = false;
      if (pending > 0) setPhase({ kind: "ask", pending });
      else await signOut();
    } catch (e) {
      working.current = false;
      setPhase({ kind: "error", text: describeError(e) });
    }
  };

  if (phase.kind === "ask") {
    const what = phase.pending === 1 ? "1 change that hasn't" : `${phase.pending} changes that haven't`;
    return (
      <View accessibilityRole="alert" style={{ gap: 12 }}>
        <ErrorText>{`You have ${what} synced. Sign out anyway? They will be lost.`}</ErrorText>
        <Button title="Sign out anyway" onPress={() => void signOut()} />
        <Button title="Cancel" onPress={() => setPhase({ kind: "idle" })} />
      </View>
    );
  }

  return (
    <View style={{ gap: 12 }}>
      {phase.kind === "error" && <ErrorText>{`Could not sign out: ${phase.text}`}</ErrorText>}
      <Button title="Sign out" busy={phase.kind === "busy"} onPress={() => void start()} />
    </View>
  );
}
