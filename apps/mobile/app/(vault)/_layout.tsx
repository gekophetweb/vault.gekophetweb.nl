import { Tabs } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { HeaderActions } from "../../src/ui/HeaderActions";
import { useTheme } from "../../src/ui/theme";

/** The three tabs of the unlocked app: Vault, Generator, Settings. */
export default function VaultLayout() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const base = {
    // No icon set in the app yet: the labels carry the tabs.
    tabBarIconStyle: { display: "none" as const },
    tabBarLabelStyle: { fontSize: 14, fontWeight: "600" as const },
    tabBarItemStyle: { justifyContent: "center" as const },
    tabBarActiveTintColor: t.accent,
    tabBarInactiveTintColor: t.ink2,
  };
  return (
    <Tabs
      screenOptions={{
        ...base,
        headerStyle: { backgroundColor: t.surface },
        headerTitleStyle: { color: t.ink },
        headerRight: () => <HeaderActions />,
        // The set height counts the phone's own navigation strip too: without it the labels are cut off.
        tabBarStyle: { backgroundColor: t.surface, borderTopColor: t.line, height: 56 + insets.bottom },
      }}
    >
      {/* The vault list draws its own top bar (the vault picker is its title), and gives the tabs' room to the results while typing. */}
      <Tabs.Screen name="index" options={{ title: "Vault", tabBarAccessibilityLabel: "Vault", headerShown: false, tabBarHideOnKeyboard: true }} />
      <Tabs.Screen name="generator" options={{ title: "Generator", tabBarAccessibilityLabel: "Generator" }} />
      <Tabs.Screen name="settings" options={{ title: "Settings", tabBarAccessibilityLabel: "Settings" }} />
    </Tabs>
  );
}
