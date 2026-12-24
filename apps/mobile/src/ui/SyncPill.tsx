import { Text, View } from "react-native";
import { syncPill } from "../sync-pill";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";
import { useVaultData } from "./use-vault-data";

/**
 * How sync stands, in the header next to Lock (spec §8.10). Only the state: the Vault tab explains it. No live region:
 * a sync runs every minute, and TalkBack would announce each one.
 */
export function SyncPill() {
  // Not compiled by the React Compiler: it reads the session while rendering, as the vault screen does.
  "use no memo";
  const { session } = useSession();
  const t = useTheme();
  useVaultData();
  const { tone, text } = syncPill(session.syncStatus());
  const [ink, soft] = { ok: [t.accent, t.accentSoft], warn: [t.warn, t.warnSoft], danger: [t.danger, t.dangerSoft] }[tone] as [string, string];
  return (
    <View
      testID="sync-pill"
      accessible
      accessibilityLabel={`Sync status: ${text}`}
      style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: soft }}
    >
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: ink }} />
      <Text numberOfLines={1} maxFontSizeMultiplier={1.3} style={{ color: ink, fontSize: SIZES.small, fontWeight: "600", flexShrink: 1 }}>
        {text}
      </Text>
    </View>
  );
}
