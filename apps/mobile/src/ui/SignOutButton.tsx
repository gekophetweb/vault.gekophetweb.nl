import { useRef, useState } from "react";
import { View } from "react-native";
import { Button, ErrorText } from "./components";
import { describeError } from "./errors";
import { useSession } from "./session-context";

type SignOutPhase = { kind: "idle" } | { kind: "busy" } | { kind: "ask"; pending: number } | { kind: "error"; text: string };

/**
 * Signs out, which wipes this phone's copy (the lock screen's way out for a forgotten master password, and the
 * settings screen's). Asks first when changes have not synced yet, as the extension does.
 */
export function SignOutButton() {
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
