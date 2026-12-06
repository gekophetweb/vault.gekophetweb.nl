import { Link } from "expo-router";
import { Text, View } from "react-native";
import { Button, Heading, Hint } from "../../src/ui/components";
import { useSession } from "../../src/ui/session-context";
import { useTheme } from "../../src/ui/theme";

// Placeholder until the vault screens land (Task 8): signed in and unlocked, with a way to lock.
export default function VaultScreen() {
  const { state, session } = useSession();
  const t = useTheme();
  return (
    <View style={{ flex: 1, backgroundColor: t.bg, justifyContent: "center", padding: 24, gap: 16 }}>
      <Heading>Vault</Heading>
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
