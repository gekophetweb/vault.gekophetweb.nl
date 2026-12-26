import { Pressable, Text, View } from "react-native";
import { useSession } from "./session-context";
import { SyncPill } from "./SyncPill";
import { useTheme } from "./theme";

/** The right side of the top bar on the three tabs: how sync stands, and Lock (spec §8.10). */
export function HeaderActions() {
  const t = useTheme();
  const { session } = useSession();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1 }}>
      <SyncPill />
      <Pressable accessibilityRole="button" accessibilityLabel="Lock" onPress={() => void session.lock()} hitSlop={8} style={{ minHeight: 48, justifyContent: "center", paddingHorizontal: 16 }}>
        <Text style={{ color: t.accent, fontSize: 15, fontWeight: "600" }}>Lock</Text>
      </Pressable>
    </View>
  );
}
