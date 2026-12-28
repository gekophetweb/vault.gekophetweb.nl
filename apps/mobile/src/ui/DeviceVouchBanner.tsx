import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { Button, ErrorText, Hint, Notice } from "./components";
import { describeError } from "./errors";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";
import { useVaultData } from "./use-vault-data";

export const DEVICE_VOUCH_COPY =
  "Your teams stay closed on this phone until another of your devices confirms it. Open the vault in the web app or the browser extension where you're already signed in. The app there has to be up to date.";
export const DEVICE_VOUCH_WARNING =
  "Only continue if you aren't signed in anywhere else. Without another device, this phone can't tell whether the server shows it your teams as they are now, or as they were before, for example before someone was removed.";

/**
 * This phone waits for another of the user's devices to confirm what it sees of the account (fresh-device rollback
 * design): its teams stay closed until then. "I have no other device" warns first, then vouches for this phone.
 */
export function DeviceVouchBanner() {
  // Not compiled by the React Compiler: this reads the session while rendering (as ConfirmTeamsBanner).
  "use no memo";
  const { session } = useSession();
  const t = useTheme();
  useVaultData();
  const [warning, setWarning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);
  if (!session.deviceUnvouched()) return null;

  const vouch = async () => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      await session.vouchDevice();
      setWarning(false);
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: 8, padding: 12, borderRadius: SIZES.r, backgroundColor: t.bg, borderWidth: 1, borderColor: t.accent }}>
      <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>
        Confirm this phone
      </Text>
      <Hint>{DEVICE_VOUCH_COPY}</Hint>
      {error && <ErrorText>{error}</ErrorText>}
      {!warning ? (
        <Button title="I have no other device" onPress={() => setWarning(true)} />
      ) : (
        <>
          <Notice>{DEVICE_VOUCH_WARNING}</Notice>
          <Button title="I have no other device, open my teams" busy={busy} disabled={busy} onPress={() => void vouch()} />
          <Button title="Cancel" disabled={busy} onPress={() => setWarning(false)} />
        </>
      )}
    </View>
  );
}
