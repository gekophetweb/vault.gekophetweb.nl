import { View } from "react-native";
import { Hint } from "../../src/ui/components";
import { useTheme } from "../../src/ui/theme";

// Placeholder until the generator screen lands (Task 10).
export default function GeneratorScreen() {
  const t = useTheme();
  return (
    <View style={{ flex: 1, padding: 24, backgroundColor: t.bg }}>
      <Hint>The password generator is coming.</Hint>
    </View>
  );
}
