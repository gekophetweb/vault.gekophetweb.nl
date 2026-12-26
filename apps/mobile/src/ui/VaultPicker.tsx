import { useRouter } from "expo-router";
import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { VaultOption } from "../vault-data";
import { vaultLabel } from "../views";
import { Button, ErrorText } from "./components";
import { describeError } from "./errors";
import { CheckIcon, ChevronDownIcon, SettingsIcon } from "./icons";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";
import { useVaultData } from "./use-vault-data";

/** The chosen vault as text: a team says it is one, whatever its name is. A choice that is gone shows as everything, as the list does. */
export function chosenVault(options: readonly VaultOption[], choice: string): { id: string; label: string } {
  const o = options.find((x) => x.id === choice);
  return o ? { id: o.id, label: vaultLabel(o.name, o.kind === "team") } : { id: "all", label: "All vaults" };
}

/**
 * The vault list's title: the chosen vault. It opens a sheet with "All vaults", My vault, personal vaults and teams (grouped,
 * as on the web), the settings of each personal vault, and the entries for a new vault or team (spec §5.3). The session keeps
 * the pick. Teams waiting for "I know this team" are the banner's business.
 */
export function VaultPicker() {
  // Not compiled by the React Compiler: this reads the session's data while rendering, and the compiler would cache
  // those reads on the session, so a change useVaultData re-renders for would not show.
  "use no memo";
  const { session, state } = useSession();
  const router = useRouter();
  const t = useTheme();
  const insets = useSafeAreaInsets();
  useVaultData();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const spaces = session.vaultOptions();
  const options: VaultOption[] = [{ id: "all", name: "All vaults", kind: "mine" }, ...spaces];
  const chosen = chosenVault(spaces, state.vaultChoice);

  const show = () => {
    setError(null);
    setOpen(true);
  };
  const pick = async (id: string) => {
    setError(null);
    try {
      await session.setVaultChoice(id);
      setOpen(false);
    } catch (e) {
      setError(describeError(e));
    }
  };
  const leaveFor = (go: () => void) => () => {
    setOpen(false);
    go();
  };

  const row = (o: VaultOption) => {
    const on = o.id === chosen.id;
    return (
      <View key={o.id} style={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable
          accessibilityRole="radio"
          accessibilityLabel={o.name}
          accessibilityState={{ checked: on }}
          onPress={() => void pick(o.id)}
          style={{ flex: 1, minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, borderRadius: SIZES.r, backgroundColor: on ? t.accentSoft : t.surface }}
        >
          <Text style={{ flex: 1, color: t.ink, fontSize: SIZES.text, fontWeight: on ? "700" : "400" }}>{o.name}</Text>
          {on && <CheckIcon color={t.accent} />}
        </Pressable>
        {o.kind === "vault" && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Vault settings: ${o.name}`}
            onPress={leaveFor(() => router.push({ pathname: "/space-settings", params: { id: o.id } }))}
            style={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
          >
            <SettingsIcon color={t.ink2} />
          </Pressable>
        )}
      </View>
    );
  };
  const group = (title: string | null, list: readonly VaultOption[]) =>
    list.length === 0 ? null : (
      <View style={{ gap: 4 }}>
        {title && <Text style={{ color: t.ink2, fontSize: SIZES.small, fontWeight: "600", paddingHorizontal: 12, paddingTop: 8 }}>{title}</Text>}
        <View accessibilityRole="radiogroup" accessibilityLabel={title ?? "Vault"} style={{ gap: 4 }}>
          {list.map(row)}
        </View>
      </View>
    );

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Vault: ${chosen.label}`}
        accessibilityHint="Opens the list of vaults"
        onPress={show}
        style={{ flexShrink: 1, minHeight: 48, flexDirection: "row", alignItems: "center", gap: 2, paddingLeft: 16, paddingRight: 8 }}
      >
        <Text numberOfLines={1} style={{ flexShrink: 1, color: t.ink, fontSize: 20, fontWeight: "500" }}>
          {chosen.label}
        </Text>
        <ChevronDownIcon color={t.ink} />
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.5)" }}>
          <Pressable accessibilityLabel="Close vaults" onPress={() => setOpen(false)} style={StyleSheet.absoluteFill} />
          <View
            accessibilityViewIsModal
            style={{ maxHeight: "80%", gap: 12, padding: 16, paddingBottom: 16 + insets.bottom, borderTopLeftRadius: SIZES.rLarge, borderTopRightRadius: SIZES.rLarge, backgroundColor: t.surface }}
          >
            <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.h2, fontWeight: "600", paddingHorizontal: 12 }}>
              Choose a vault
            </Text>
            {error && <ErrorText>{error}</ErrorText>}
            <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ gap: 4 }}>
              {group(null, options.filter((o) => o.kind === "mine"))}
              {group("Vaults", options.filter((o) => o.kind === "vault"))}
              {group("Teams", options.filter((o) => o.kind === "team"))}
            </ScrollView>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button title="New vault" style={{ flex: 1 }} onPress={leaveFor(() => router.push({ pathname: "/space-new", params: { kind: "vault" } }))} />
              <Button title="New team" style={{ flex: 1 }} onPress={leaveFor(() => router.push({ pathname: "/space-new", params: { kind: "team" } }))} />
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}
