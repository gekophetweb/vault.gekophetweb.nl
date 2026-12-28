import { useLocalSearchParams, useRouter } from "expo-router";
import { useRef, useState } from "react";
import { Linking, ScrollView } from "react-native";
import { Button, ErrorText, Field, Hint, LinkText, Notice } from "../src/ui/components";
import { describeError } from "../src/ui/errors";
import { useSession } from "../src/ui/session-context";
import { useTheme } from "../src/ui/theme";
import { useVaultData } from "../src/ui/use-vault-data";
import { webAppUrl } from "../src/ui/web-links";

/**
 * Rename or delete a personal vault. Deleting asks for the master password (checked on this phone) and, when the
 * account has 2FA, the authenticator code. Teams are managed on the web: they show a link instead.
 */
export default function SpaceSettingsScreen() {
  // Not compiled by the React Compiler: this reads the session's data while rendering, and the compiler would cache
  // those reads on the session, so a change useVaultData re-renders for would not show.
  "use no memo";
  const { session, state } = useSession();
  const router = useRouter();
  const t = useTheme();
  useVaultData();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const space = session.vaultOptions().find((o) => o.id === id);
  const [name, setName] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [busy, setBusy] = useState<"rename" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);

  if (!space) {
    return (
      <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 16 }}>
        <Hint>This vault is no longer available.</Hint>
        <Button title="Back" onPress={() => router.back()} />
      </ScrollView>
    );
  }
  if (space.kind !== "vault") {
    return (
      <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 16 }}>
        <Hint>Teams are managed on the web.</Hint>
        <LinkText title="Manage teams" onPress={() => void Linking.openURL(webAppUrl(state.server, "teams")).catch(() => undefined)} />
      </ScrollView>
    );
  }

  const shown = name ?? space.ownName ?? space.name;
  const guarded = async (kind: "rename" | "delete", fn: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(kind);
    setError(null);
    try {
      await fn();
    } catch (e) {
      if ((e as { code?: unknown }).code === "totp_required") setNeedCode(true);
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(null);
    }
  };
  const rename = () => guarded("rename", () => session.renameSpace(space.id, shown.trim()));
  const remove = () =>
    guarded("delete", async () => {
      await session.deleteSpace(space.id, password, needCode ? code.trim() : undefined);
      router.back();
    });

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 16 }} keyboardShouldPersistTaps="handled">
      <Field label="Name" value={shown} onChangeText={setName} maxLength={200} autoCapitalize="sentences" />
      <Button title="Save name" primary busy={busy === "rename"} disabled={shown.trim() === "" || shown.trim() === (space.ownName ?? space.name) || busy !== null} onPress={() => void rename()} />
      <Notice>{`This deletes ${space.name} and every item in it. It can't be undone.`}</Notice>
      <Field label="Master password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="current-password" />
      {needCode && <Field label="Code from your authenticator app" value={code} onChangeText={(v) => setCode(v.replace(/\s/g, ""))} keyboardType="number-pad" autoComplete="one-time-code" maxLength={10} mono />}
      {error && <ErrorText>{error}</ErrorText>}
      <Button title="Delete vault" busy={busy === "delete"} disabled={password === "" || busy !== null} onPress={() => void remove()} />
    </ScrollView>
  );
}
