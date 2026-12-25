import { useLocalSearchParams, useRouter } from "expo-router";
import { useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, Text, View } from "react-native";
import { urlHost } from "../../src/views";
import { webUrl } from "../../src/web-url";
import { Button, ErrorText, Hint } from "../../src/ui/components";
import { CopyButton } from "../../src/ui/CopyButton";
import { describeError } from "../../src/ui/errors";
import { useSession } from "../../src/ui/session-context";
import { SIZES, useTheme } from "../../src/ui/theme";
import { TotpCode } from "../../src/ui/TotpCode";
import { useVaultData } from "../../src/ui/use-vault-data";

function Field({ label, children, copy }: { label: string; children: ReactNode; copy?: { label: string; value: string; secret: boolean } }) {
  const t = useTheme();
  return (
    <View style={{ gap: 4, padding: 12, borderRadius: SIZES.r, backgroundColor: t.surface, borderWidth: 1, borderColor: t.line }}>
      <Text style={{ color: t.ink2, fontSize: SIZES.small, fontWeight: "600" }}>{label}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ flex: 1, gap: 4 }}>{children}</View>
        {copy && <CopyButton label={copy.label} secret={copy.secret} value={() => copy.value} />}
      </View>
    </View>
  );
}

function Value({ children, mono }: { children: ReactNode; mono?: boolean }) {
  const t = useTheme();
  return <Text style={{ color: t.ink, fontSize: SIZES.text, ...(mono ? { fontFamily: "monospace" } : {}) }}>{children}</Text>;
}

/** A secret shown as dots until the user asks to see it. Copying it is a secret copy (cleared after 30 s). */
function Secret({ label, value }: { label: string; value: string }) {
  const t = useTheme();
  const [shown, setShown] = useState(false);
  // "Show password", "Show PIN": the name the user gave a custom field stays as typed.
  const noun = label === "Password" ? "password" : label;
  return (
    <Field label={label} copy={{ label: `Copy ${noun}`, value, secret: true }}>
      <Value mono>{shown ? value : "••••••••"}</Value>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${shown ? "Hide" : "Show"} ${noun}`}
        onPress={() => setShown((s) => !s)}
        hitSlop={8}
      >
        <Text style={{ color: t.accent, fontSize: SIZES.small, fontWeight: "600", textDecorationLine: "underline" }}>{shown ? "Hide" : "Show"}</Text>
      </Pressable>
    </Field>
  );
}

/** One item (spec §8.4): its fields with copy buttons, the live 2FA code, Open for a web address, and Delete. */
export default function ItemScreen() {
  // Not compiled by the React Compiler: this screen reads the item from the session while rendering, and the
  // compiler would cache that read on the route params, so a save (a 2FA code added) would leave the old item shown
  // until the screen opened again. useVaultData re-renders it; every render must read the session again.
  "use no memo";
  const { id, vault } = useLocalSearchParams<{ id: string; vault: string }>();
  const { session } = useSession();
  const router = useRouter();
  const t = useTheme();
  useVaultData();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const row = session.item(vault, id);
  if (!row) {
    return (
      <View style={{ flex: 1, padding: 24, gap: 16, backgroundColor: t.bg }}>
        <Text style={{ color: t.ink, fontSize: SIZES.text }}>This item no longer exists.</Text>
        <Button title="Back" onPress={() => router.back()} />
      </View>
    );
  }
  const { payload } = row;
  const folder = row.folderId ? session.folders(row.vault).find((f) => f.id === row.folderId)?.name : undefined;
  // Only the first address, and only a web page: an item shared by a team is written by other people (no intent:, file:
  // ...), and skipping one that can't be opened would open another than the user expects (security review 2026-12-23).
  const openUrl = payload.urls[0] ? webUrl(payload.urls[0].url) : null;

  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await session.deleteItem(row.vault, row.id);
      router.back();
    } catch (e) {
      setError(describeError(e));
      setDeleting(false);
    }
  };

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 12 }}>
      <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.h1, fontWeight: "600" }}>
        {payload.name}
      </Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        {openUrl && <Button title="Open" style={{ flex: 1 }} onPress={() => void Linking.openURL(openUrl).catch(() => setError("Could not open this address."))} />}
        <Button title="Edit" style={{ flex: 1 }} onPress={() => router.push({ pathname: "/item/edit", params: { id: row.id, vault: row.vault } })} />
        <Button title="Delete" style={{ flex: 1 }} onPress={() => setConfirmDelete(true)} />
      </View>
      {openUrl && <Hint>{`Opens ${urlHost(openUrl)}`}</Hint>}
      {confirmDelete && (
        <View accessibilityRole="alert" style={{ gap: 8, padding: 12, borderRadius: SIZES.r, backgroundColor: t.dangerSoft }}>
          <Text style={{ color: t.danger, fontSize: SIZES.text }}>Move this item to the trash?</Text>
          <Button title="Move to trash" primary busy={deleting} onPress={() => void remove()} />
          <Button title="Cancel" disabled={deleting} onPress={() => setConfirmDelete(false)} />
        </View>
      )}
      {error && <ErrorText>{error}</ErrorText>}
      <Field label="Vault">
        <Value>{row.vaultName}</Value>
      </Field>
      {folder && (
        <Field label="Folder">
          <Value>{folder}</Value>
        </Field>
      )}
      {payload.username ? (
        <Field label="Username" copy={{ label: "Copy username", value: payload.username, secret: false }}>
          <Value>{payload.username}</Value>
        </Field>
      ) : null}
      {payload.password ? <Secret label="Password" value={payload.password} /> : null}
      {payload.totp && (
        <Field label="One-time code">
          <TotpCode config={payload.totp} />
        </Field>
      )}
      {payload.urls.length > 0 && (
        <Field label="Websites">
          {payload.urls.map((u, i) => (
            <Value key={i}>{u.url}</Value>
          ))}
        </Field>
      )}
      {payload.notes ? (
        <Field label="Notes">
          <Value>{payload.notes}</Value>
        </Field>
      ) : null}
      {payload.fields.map((f, i) =>
        f.hidden ? (
          <Secret key={i} label={f.name} value={f.value} />
        ) : (
          <Field key={i} label={f.name} copy={{ label: `Copy ${f.name}`, value: f.value, secret: false }}>
            <Value>{f.value}</Value>
          </Field>
        ),
      )}
    </ScrollView>
  );
}
