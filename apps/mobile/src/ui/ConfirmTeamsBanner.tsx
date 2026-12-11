import { useRef, useState } from "react";
import { Modal, Pressable, Text, View } from "react-native";
import { Button, ErrorText, Field, Notice } from "./components";
import { describeError } from "./errors";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";
import { useVaultData } from "./use-vault-data";
import type { MismatchedTeamRow as MismatchedTeamRowData } from "../vault-data";

const MISMATCH_WARNING = "This team's key doesn't match the one your account trusts.";
const RESET_WARNING =
  "Only do this if you're sure the team is genuine: this device will accept the next key the server offers and trust it from then on. Changes to this team on this device that haven't synced yet are discarded.";

/** The reset on a phone that holds a key for the team keeps that key and makes it the trusted one. */
const HELD_RESET_WARNING =
  "Only do this if you're sure the key on this device is the right one: your account will trust it from then on, and your devices that hold a different key close this team. This device keeps its key and its copy of the team; it takes no key from the server. If you aren't sure, don't reset here. A key that's wrong can't open the items your team already had: if your other device shows them, that one has the right key.";

const OTHER_DEVICE_RESET =
  "Another of your devices trusts a different key for this team. If this device has the right key, reset the trusted key here.";

/** Check again takes the key that matches the account's anchor, whichever device's reset put it there. */
const CHECK_AGAIN_CAUTION =
  "If you believe this device has the right key, don't check again here: checking again takes the key your account now trusts.";

const CHECK_AGAIN_EXPLANATION =
  "This device drops its copy of the team and waits for the key your account trusts. Changes to this team on this device that haven't synced yet are discarded.";

/**
 * A team whose key doesn't match the anchor: its name when this phone's key still opens it, otherwise a stand-in
 * with the role and member count (see VaultData.mismatchedTeams). Resetting asks for the master password (checked
 * on this phone).
 */
function MismatchedTeamRow({ id, name, hint, canCheckAgain, heldKeyMismatch }: MismatchedTeamRowData) {
  const { session } = useSession();
  const t = useTheme();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);
  const checkAgain = async () => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      await session.checkTeamAgain(id);
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const reset = async () => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      await session.resetTeamAnchor(id, password);
      setPassword("");
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  return (
    <View style={{ gap: 8, padding: 12, borderRadius: SIZES.r, backgroundColor: t.bg, borderWidth: 1, borderColor: t.line }}>
      <Text style={{ color: t.ink, fontSize: SIZES.text }}>{name}</Text>
      {hint !== null && <Text style={{ color: t.ink2, fontSize: SIZES.small }}>{hint}</Text>}
      <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>{MISMATCH_WARNING}</Text>
      {canCheckAgain && (
        <>
          <Notice>{CHECK_AGAIN_EXPLANATION}</Notice>
          <Button title="Check again on this device" busy={busy} disabled={busy} onPress={() => void checkAgain()} />
          <Notice>{CHECK_AGAIN_CAUTION}</Notice>
        </>
      )}
      {/* A key taken after the anchor is the suspect: check again is its only way out, never the reset. */}
      {!canCheckAgain && (
        <>
          {heldKeyMismatch && <Notice>{OTHER_DEVICE_RESET}</Notice>}
          <Notice>{heldKeyMismatch ? HELD_RESET_WARNING : RESET_WARNING}</Notice>
          <Field label="Master password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="current-password" />
        </>
      )}
      {error && <ErrorText>{error}</ErrorText>}
      {!canCheckAgain && <Button title="Reset trusted key" busy={busy} disabled={password === "" || busy} onPress={() => void reset()} />}
    </View>
  );
}

/**
 * "N teams need your OK on this device": the unverified spaces and the teams that were dropped from this phone and
 * are listed again. Opens the list where each one is confirmed with "I know this team" (their names are not trusted).
 */
export function ConfirmTeamsBanner() {
  // Not compiled by the React Compiler: this reads the teams from the session while rendering, and the compiler would
  // cache those reads on the session, so a team confirmed or a key reset would not show.
  "use no memo";
  const { session } = useSession();
  const t = useTheme();
  useVaultData();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [acknowledging, setAcknowledging] = useState<string | null>(null);
  const working = useRef(false);
  const teams = session.teamsToConfirm();
  const mismatched = session.mismatchedTeams();
  const count = teams.length + mismatched.length;
  if (count === 0 && !open) return null;
  const label = `${count} ${count === 1 ? "team needs" : "teams need"} your OK on this device`;

  const acknowledge = async (id: string) => {
    if (working.current) return;
    working.current = true;
    setAcknowledging(id);
    setError(null);
    try {
      await session.acknowledgeTeam(id);
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
      setAcknowledging(null);
    }
  };

  return (
    <>
      {count > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          onPress={() => setOpen(true)}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 14, borderRadius: SIZES.r, borderWidth: 1, borderColor: t.accent, backgroundColor: t.accentSoft }}
        >
          <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>{label}</Text>
        </Pressable>
      )}
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={{ flex: 1, justifyContent: "center", padding: 24, backgroundColor: "rgba(0,0,0,0.5)" }}>
          <View accessibilityViewIsModal style={{ maxHeight: "80%", borderRadius: SIZES.rLarge, padding: 16, gap: 12, backgroundColor: t.surface }}>
            <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.h2, fontWeight: "600" }}>
              Teams to confirm
            </Text>
            {error && <ErrorText>{error}</ErrorText>}
            {teams.map((team) => (
              <View key={team.id} style={{ gap: 8, padding: 12, borderRadius: SIZES.r, backgroundColor: t.bg, borderWidth: 1, borderColor: t.line }}>
                <Text style={{ color: t.ink, fontSize: SIZES.text }}>{team.name}</Text>
                <Button title="I know this team" busy={acknowledging === team.id} disabled={acknowledging !== null} onPress={() => void acknowledge(team.id)} />
              </View>
            ))}
            {mismatched.map((row) => (
              <MismatchedTeamRow key={row.id} {...row} />
            ))}
            <Button title="Close" onPress={() => setOpen(false)} />
          </View>
        </View>
      </Modal>
    </>
  );
}
