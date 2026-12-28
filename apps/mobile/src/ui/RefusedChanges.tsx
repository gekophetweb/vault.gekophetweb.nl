import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { REFUSED_SHOWN, discardQuestion } from "../views";
import { Button, ErrorText, Hint, Notice } from "./components";
import { describeError } from "./errors";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";
import { useVaultData } from "./use-vault-data";

/**
 * The changes the server refused: kept on this phone only, and for one in the trash, or one kept after a key change,
 * nothing else in the app shows it (security audit 2026-12-27, twelfth round).
 */
export function RefusedChanges() {
  // Not compiled by the React Compiler: this reads the changes from the session while rendering (as ConfirmTeamsBanner).
  "use no memo";
  const { session } = useSession();
  const t = useTheme();
  useVaultData();
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);
  const changes = session.refusedChanges();
  if (changes.length === 0) return null;
  const run = async (fn: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
      setAsking(null);
    } catch (e) {
      setError(describeError(e));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const more = changes.length - REFUSED_SHOWN;
  return (
    <View style={{ gap: 8 }}>
      <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>
        Changes the server refused
      </Text>
      <Hint>These are kept on this phone only.</Hint>
      {error && <ErrorText>{error}</ErrorText>}
      {changes.slice(0, REFUSED_SHOWN).map((r) => {
        const key = `${r.vault}/${r.id}`;
        const name = r.name === null ? `${r.kind === "folder" ? "A folder" : "An item"} that can't be opened` : r.name || "Untitled";
        return (
          <View key={key} style={{ gap: 6, padding: 12, borderRadius: SIZES.r, backgroundColor: t.bg, borderWidth: 1, borderColor: t.line }}>
            <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>{name}</Text>
            <Hint>{`${r.vaultName}. ${r.trashed ? "In the trash. " : ""}${r.message}`}</Hint>
            {asking === key ? (
              <>
                <Notice>{discardQuestion(r)}</Notice>
                <Button title="Keep it" disabled={busy} onPress={() => setAsking(null)} />
                <Button title="Discard for good" busy={busy} onPress={() => void run(() => session.discardRefused(r.vault, r.id))} />
              </>
            ) : (
              <>
                {r.canSave && <Button title="Save again" label={`Save again: ${name}`} disabled={busy} onPress={() => void run(() => session.saveRefused(r.vault, r.id))} />}
                <Button title="Discard" label={`Discard: ${name}`} disabled={busy} onPress={() => setAsking(key)} />
              </>
            )}
          </View>
        );
      })}
      {more > 0 && <Hint>{`And ${more} more.`}</Hint>}
    </View>
  );
}
