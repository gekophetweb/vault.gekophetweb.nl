import { useLocalSearchParams, useRouter } from "expo-router";
import { useRef, useState } from "react";
import { ScrollView } from "react-native";
import { Button, ErrorText, Field, Hint } from "../src/ui/components";
import { describeError } from "../src/ui/errors";
import { useSession } from "../src/ui/session-context";
import { useTheme } from "../src/ui/theme";

/** A new personal vault (`kind=vault`) or team (`kind=team`): a name, then the new space is the chosen one. */
export default function SpaceNewScreen() {
  const { session } = useSession();
  const router = useRouter();
  const t = useTheme();
  const { kind } = useLocalSearchParams<{ kind?: string }>();
  const team = kind === "team";
  const noun = team ? "team" : "vault";
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);
  const ready = name.trim() !== "";

  const create = async () => {
    if (!ready || working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      const id = await (team ? session.createTeam(name.trim()) : session.createVault(name.trim()));
      await session.setVaultChoice(id);
      router.back();
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 16 }} keyboardShouldPersistTaps="handled">
      <Field label="Name" value={name} onChangeText={setName} maxLength={200} autoCapitalize="sentences" />
      <Hint>{team ? "Invite members on the web, under Manage teams." : "A vault of your own, next to My vault."}</Hint>
      {error && <ErrorText>{error}</ErrorText>}
      <Button title={`Create ${noun}`} primary busy={busy} disabled={!ready} onPress={() => void create()} />
      <Button title="Cancel" onPress={() => router.back()} />
    </ScrollView>
  );
}
