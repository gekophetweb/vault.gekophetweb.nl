import { useRouter } from "expo-router";
import { Pressable, Text, View } from "react-native";
import type { VaultOption } from "../vault-data";
import { Button, ErrorText } from "./components";
import { describeError } from "./errors";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";
import { useVaultData } from "./use-vault-data";
import { useState } from "react";

/**
 * "All vaults", My vault, personal vaults and teams (grouped, as on the web), and the entries for a new vault or
 * team (spec §5.3). The session keeps the pick. Teams waiting for "I know this team" are the banner's business.
 */
export function VaultSwitcher() {
  // Not compiled by the React Compiler: this reads the session's data while rendering, and the compiler would cache
  // those reads on the session, so a change useVaultData re-renders for would not show.
  "use no memo";
  const { session, state } = useSession();
  const router = useRouter();
  const t = useTheme();
  useVaultData();
  const [error, setError] = useState<string | null>(null);
  const spaces = session.vaultOptions();
  const options = [{ id: "all", name: "All vaults", kind: "mine" as const }, ...spaces];
  // A choice that is gone (team left, not acknowledged) shows as everything, as the list does.
  const picked = options.some((o) => o.id === state.vaultChoice) ? state.vaultChoice : "all";
  const pickedSpace = spaces.find((o) => o.id === picked);

  const pick = (id: string) => {
    setError(null);
    session.setVaultChoice(id).catch((e: unknown) => setError(describeError(e)));
  };

  const chips = (list: readonly VaultOption[]) =>
    list.map((o) => {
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
    });
  const group = (title: string | null, list: readonly VaultOption[]) =>
    list.length === 0 ? null : (
      <View style={{ gap: 6 }}>
        {title && <Text style={{ color: t.ink2, fontSize: SIZES.small, fontWeight: "600" }}>{title}</Text>}
        <View accessibilityRole="radiogroup" accessibilityLabel={title ?? "Vault"} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {chips(list)}
        </View>
      </View>
    );

  return (
    <View style={{ gap: 12 }}>
      {group(null, options.filter((o) => o.kind === "mine"))}
      {group("Vaults", options.filter((o) => o.kind === "vault"))}
      {group("Teams", options.filter((o) => o.kind === "team"))}
      {error && <ErrorText>{error}</ErrorText>}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button title="New vault" onPress={() => router.push({ pathname: "/space-new", params: { kind: "vault" } })} />
        <Button title="New team" onPress={() => router.push({ pathname: "/space-new", params: { kind: "team" } })} />
        {pickedSpace?.kind === "vault" && <Button title="Vault settings" onPress={() => router.push({ pathname: "/space-settings", params: { id: pickedSpace.id } })} />}
      </View>
    </View>
  );
}
