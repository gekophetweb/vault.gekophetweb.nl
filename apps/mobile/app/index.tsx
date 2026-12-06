import { Link } from "expo-router";
import { StyleSheet, Text, View } from "react-native";

// Placeholder until the session and screens land: one "Vault" screen.
export default function HomeScreen() {
  return (
    <View style={styles.container}>
      <Text style={styles.title}>Vault</Text>
      {__DEV__ && (
        <Link href="/self-test" style={styles.link}>
          Crypto self-test
        </Link>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16 },
  title: { fontSize: 28, fontWeight: "600" },
  link: { fontSize: 16, color: "#208AEF" },
});
