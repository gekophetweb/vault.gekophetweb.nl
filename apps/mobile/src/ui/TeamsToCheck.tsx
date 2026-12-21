import { useRouter } from "expo-router";
import { Text, View } from "react-native";
import { CONFLICT_COPY, UNVERIFIABLE_COPY } from "../views";
import { Button, Hint } from "./components";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";
import { useVaultData } from "./use-vault-data";

/**
 * The teams that wait for the user's safety-number check with an admin, or whose member list doesn't match on
 * their devices (signed member lists on; the session lists none otherwise). Each opens the check. Also the teams waiting
 * for an admin to check the user's new key: those open the user's side of that check (they show their code).
 */
export function TeamsToCheck() {
  // Not compiled by the React Compiler: this reads the teams from the session while rendering (as ConfirmTeamsBanner).
  "use no memo";
  const { session } = useSession();
  const router = useRouter();
  const t = useTheme();
  useVaultData();
  const teams = session.teamsToCheck();
  const reconfirm = session.teamsAwaitingReconfirm();
  if (teams.length === 0 && reconfirm.length === 0) return null;
  const openCheck = (params: { team: string; reconfirm?: string }) => router.push({ pathname: "/team-check", params });
  return (
    <View style={{ gap: 8 }}>
      {reconfirm.map((team) => (
        <View key={`reconfirm-${team.id}`} style={{ gap: 6, padding: 12, borderRadius: SIZES.r, backgroundColor: t.bg, borderWidth: 1, borderColor: t.accent }}>
          <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>{team.name}</Text>
          <Hint>Waiting for an admin to check your new key</Hint>
          <Button
            title="Check with an admin"
            primary
            onPress={() => openCheck({ team: team.id, reconfirm: "1" })}
          />
        </View>
      ))}
      {teams.map((team) => (
        <View key={team.id} style={{ gap: 6, padding: 12, borderRadius: SIZES.r, backgroundColor: t.bg, borderWidth: 1, borderColor: t.accent }}>
          <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>{team.name}</Text>
          {team.trustState === "unverifiable" ? (
            // Nobody to check with (R37): nothing to do here.
            <Hint>{UNVERIFIABLE_COPY}</Hint>
          ) : team.trustState === "conflict" ? (
            <Text style={{ color: t.danger, fontSize: SIZES.text }}>{CONFLICT_COPY}</Text>
          ) : (
            <Hint>{`Waiting for your check with ${team.admin}`}</Hint>
          )}
          {team.trustState !== "unverifiable" && (
            <Button title="Check now" primary onPress={() => openCheck({ team: team.id })} />
          )}
        </View>
      ))}
    </View>
  );
}
