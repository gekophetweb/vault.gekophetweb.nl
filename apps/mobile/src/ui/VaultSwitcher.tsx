import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Button, ErrorText } from "./components";
import { describeError } from "./errors";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";
import { useVaultData } from "./use-vault-data";

/**
 * "All vaults", every vault the user can use, and the teams that still need "I know this team" (spec §8.3).
 * The session keeps the pick.
 */
export function VaultSwitcher() {
  const { session, state } = useSession();
  const t = useTheme();
  useVaultData();
  const [error, setError] = useState<string | null>(null);
  const [acknowledging, setAcknowledging] = useState<string | null>(null);
  const working = useRef(false);
  const options = [{ id: "all", name: "All vaults" }, ...session.vaultOptions()];
  // A choice that is gone (team left, not acknowledged) shows as everything, as the list does.
  const picked = options.some((o) => o.id === state.vaultChoice) ? state.vaultChoice : "all";
  const teams = session.teamsToConfirm();

  const pick = (id: string) => {
    setError(null);
    session.setVaultChoice(id).catch((e: unknown) => setError(describeError(e)));
  };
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
    <View style={{ gap: 12 }}>
      <View accessibilityRole="radiogroup" accessibilityLabel="Vault" style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {options.map((o) => {
          const on = o.id === picked;
          return (
            <Pressable
              key={o.id}
              accessibilityRole="radio"
              accessibilityLabel={o.name}
              accessibilityState={{ checked: on }}
              onPress={() => pick(o.id)}
              style={{ minHeight: 40, justifyContent: "center", paddingHorizontal: 14, borderRadius: 20, borderWidth: 1, borderColor: on ? t.accent : t.line, backgroundColor: on ? t.accentSoft : t.surface }}
            >
              <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: on ? "700" : "500" }}>{o.name}</Text>
            </Pressable>
          );
        })}
      </View>
      {error && <ErrorText>{error}</ErrorText>}
      {teams.length > 0 && (
        <View style={{ gap: 8 }}>
          <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.h2, fontWeight: "600" }}>
            Teams to confirm
          </Text>
          {teams.map((team) => (
            <View key={team.id} style={{ gap: 8, padding: 12, borderRadius: SIZES.r, backgroundColor: t.surface, borderWidth: 1, borderColor: t.line }}>
              <Text style={{ color: t.ink, fontSize: SIZES.text }}>{team.name}</Text>
              <Button title="I know this team" busy={acknowledging === team.id} disabled={acknowledging !== null} onPress={() => void acknowledge(team.id)} />
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
