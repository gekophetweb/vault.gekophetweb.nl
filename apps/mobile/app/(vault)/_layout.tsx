import { Tabs } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { useSession } from "../../src/ui/session-context";
import { SyncPill } from "../../src/ui/SyncPill";
import { useTheme } from "../../src/ui/theme";

/** The three tabs of the unlocked app: Vault, Generator, Settings. */
export default function VaultLayout() {
  const t = useTheme();
  const { session } = useSession();
  const base = {
    // No icon set in the app yet: the labels carry the tabs.
    tabBarIconStyle: { display: "none" as const },
    tabBarLabelStyle: { fontSize: 14, fontWeight: "600" as const, marginBottom: 12 },
    tabBarActiveTintColor: t.accent,
    tabBarInactiveTintColor: t.ink2,
  };
  return (
    <Tabs
      screenOptions={{
        ...base,
        headerStyle: { backgroundColor: t.surface },
        headerTitleStyle: { color: t.ink },
        headerRight: () => (
          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1 }}>
            <SyncPill />
            <Pressable accessibilityRole="button" accessibilityLabel="Lock" onPress={() => void session.lock()} hitSlop={8} style={{ minHeight: 48, justifyContent: "center", paddingHorizontal: 16 }}>
              <Text style={{ color: t.accent, fontSize: 15, fontWeight: "600" }}>Lock</Text>
            </Pressable>
          </View>
        ),
        tabBarStyle: { backgroundColor: t.surface, borderTopColor: t.line, height: 56 },
      }}
    >
      <Tabs.Screen name="index" options={{ title: "Vault", tabBarAccessibilityLabel: "Vault" }} />
      <Tabs.Screen name="generator" options={{ title: "Generator", tabBarAccessibilityLabel: "Generator" }} />
      <Tabs.Screen name="settings" options={{ title: "Settings", tabBarAccessibilityLabel: "Settings" }} />
    </Tabs>
  );
}
