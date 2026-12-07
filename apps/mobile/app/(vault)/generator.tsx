import { ScrollView } from "react-native";
import { Generator } from "../../src/ui/Generator";
import { useTheme } from "../../src/ui/theme";

/** The generator tab (spec §8.7). Leaving the tab keeps the screen mounted; the value stays only in its state. */
export default function GeneratorScreen() {
  const t = useTheme();
  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16 }}>
      <Generator />
    </ScrollView>
  );
}
