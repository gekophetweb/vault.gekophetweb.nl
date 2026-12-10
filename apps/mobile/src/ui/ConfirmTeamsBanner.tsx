import { useRef, useState } from "react";
import { Modal, Pressable, Text, View } from "react-native";
import { Button, ErrorText } from "./components";
import { describeError } from "./errors";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";
import { useVaultData } from "./use-vault-data";

/**
 * "N teams need your OK on this device": the unverified spaces and the teams that were dropped from this phone and
 * are listed again. Opens the list where each one is confirmed with "I know this team" (their names are not trusted).
 */
export function ConfirmTeamsBanner() {
  const { session } = useSession();
  const t = useTheme();
  useVaultData();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [acknowledging, setAcknowledging] = useState<string | null>(null);
  const working = useRef(false);
  const teams = session.teamsToConfirm();
  if (teams.length === 0 && !open) return null;
  const label = `${teams.length} ${teams.length === 1 ? "team needs" : "teams need"} your OK on this device`;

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
      {teams.length > 0 && (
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
            <Button title="Close" onPress={() => setOpen(false)} />
          </View>
        </View>
      </Modal>
    </>
  );
}
