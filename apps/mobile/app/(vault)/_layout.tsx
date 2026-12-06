import { Tabs } from "expo-router";
import { useTheme } from "../../src/ui/theme";

/** The three tabs of the unlocked app: Vault, Generator, Settings. */
export default function VaultLayout() {
  const t = useTheme();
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
        tabBarStyle: { backgroundColor: t.surface, borderTopColor: t.line, height: 56 },
      }}
    >
      <Tabs.Screen name="index" options={{ title: "Vault", tabBarAccessibilityLabel: "Vault" }} />
      <Tabs.Screen name="generator" options={{ title: "Generator", tabBarAccessibilityLabel: "Generator" }} />
      <Tabs.Screen name="settings" options={{ title: "Settings", tabBarAccessibilityLabel: "Settings" }} />
    </Tabs>
  );
}
