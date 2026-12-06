import { Link } from "expo-router";
import { Text, View } from "react-native";
import { Button, Hint } from "../../src/ui/components";
import { useSession } from "../../src/ui/session-context";
import { useTheme } from "../../src/ui/theme";

// Placeholder until the settings screen lands (Task 10): the account and a way to lock.
export default function SettingsScreen() {
  const { state, session } = useSession();
  const t = useTheme();
  return (
    <View style={{ flex: 1, padding: 24, gap: 16, backgroundColor: t.bg }}>
      <Hint>{state.email ?? ""}</Hint>
      <Button title="Lock" primary onPress={() => void session.lock()} />
      {__DEV__ && (
        <Link href="/self-test">
          <Text style={{ color: t.accent }}>Crypto self-test</Text>
        </Link>
      )}
    </View>
  );
}
