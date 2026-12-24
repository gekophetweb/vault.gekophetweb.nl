import * as Clipboard from "expo-clipboard";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, Switch, Text, View } from "react-native";
import { MATCH_RULES, applyTotpInput, formFromRow, fromScannedQr, newItemDefaults, validateItemForm, type ItemFormValues } from "../../src/item-form";
import { listenForScan } from "../../src/scan-channel";
import { folderOutline, PERSONAL, vaultLabel } from "../../src/views";
import { Button, ErrorText, Field, Heading, Notice, Select } from "../../src/ui/components";
import { describeError } from "../../src/ui/errors";
import { Generator } from "../../src/ui/Generator";
import { pickQrFromPicture } from "../../src/ui/qr-picture";
import { useVaultData } from "../../src/ui/use-vault-data";
import { useSession } from "../../src/ui/session-context";
import { SIZES, useTheme } from "../../src/ui/theme";
import type { VaultOption } from "../../src/vault-data";

/** Your own vaults first, then teams, marked as such: a team can have any name, "My vault" too. */
function vaultChoices(vaults: VaultOption[]): { id: string; name: string }[] {
  return [...vaults.filter((v) => v.kind !== "team"), ...vaults.filter((v) => v.kind === "team")].map((v) => ({
    id: v.id,
    name: vaultLabel(v.name, v.kind === "team"),
  }));
}

/** One of a few choices, as chips (the vault, the match rule). */
function Choice<T extends string | null>({ label, value, options, onChange }: { label: string; value: T; options: { id: T; name: string }[]; onChange: (v: T) => void }) {
  const t = useTheme();
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: "600" }}>{label}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {options.map((o) => (
          <Pressable
            key={o.id ?? "none"}
            accessibilityRole="button"
            accessibilityLabel={`${label}: ${o.name}`}
            accessibilityState={{ selected: o.id === value }}
            onPress={() => onChange(o.id)}
            style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 14, borderRadius: SIZES.r, borderWidth: 1.5, borderColor: o.id === value ? t.accent : t.line, backgroundColor: o.id === value ? t.accentSoft : t.surface }}
          >
            <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: o.id === value ? "700" : "400" }}>{o.name}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/**
 * Add an item (no `id` param) or edit one (`id` and `vault`): spec §8.5. The draft lives only in this screen's
 * state; the screen sits under the unlocked guard, so a lock unmounts it and the draft is gone.
 */
export default function ItemEditScreen() {
  // Not compiled by the React Compiler: the live reads below (is the item still there, the folders) must run on every
  // render useVaultData asks for; the compiler would cache them on the route params.
  "use no memo";
  const { id, vault } = useLocalSearchParams<{ id?: string; vault?: string }>();
  const { session, state } = useSession();
  const router = useRouter();
  const t = useTheme();

  useVaultData();
  const writable = useMemo(() => session.writableVaults(), [session]);
  // The item as the form opens on it (taken once): saving builds on this snapshot, as in the extension.
  const [started] = useState(() => {
    const row = id && vault ? session.item(vault, id) : null;
    return row ? { row } : null;
  });
  const [values, setValues] = useState<ItemFormValues>(() => {
    if (started) return formFromRow(started.row);
    const d = newItemDefaults(state.vaultChoice);
    return writable.some((v) => v.id === d.vault) ? d : { ...d, vault: PERSONAL };
  });
  // The live row is read only to notice that the item is gone (removed by a sync, or in the trash): nothing of it
  // goes into the form or the save, which build on the snapshot above.
  const unavailable = started !== null && session.item(started.row.vault, started.row.id) === null;
  const [totpDraft, setTotpDraft] = useState(values.totp);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [totpMessage, setTotpMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [generating, setGenerating] = useState(false);

  const set = (patch: Partial<ItemFormValues>) => setValues((v) => ({ ...v, ...patch }));
  const folders = session.folders(values.vault);
  const folderOptions = useMemo(
    () => [{ id: null as string | null, name: "No folder", depth: 0 }, ...folderOutline(folders).map((f) => ({ id: f.id as string | null, name: f.name, depth: f.depth }))],
    [folders],
  );

  // Takes a scanned or picked QR code into the form; says why not when it is no 2FA code.
  const takeQr = (text: string): { ok: true } | { ok: false; message: string } => {
    const r = fromScannedQr(valuesRef.current, text);
    if (!r.ok) {
      setTotpMessage(r.message);
      return r;
    }
    setValues(r.values);
    setTotpDraft(r.values.totp);
    setTotpMessage(null);
    return { ok: true };
  };
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const takeQrRef = useRef(takeQr);
  takeQrRef.current = takeQr;
  useEffect(() => listenForScan((text) => takeQrRef.current(text)), []);

  const applyTotp = (text: string) => {
    const r = applyTotpInput(valuesRef.current, text);
    if (!r.ok) {
      setTotpMessage(r.message);
      return;
    }
    setValues(r.values);
    setTotpDraft(r.values.totp);
    setTotpMessage(null);
  };

  const paste = async () => {
    try {
      applyTotp(await Clipboard.getStringAsync());
    } catch {
      setTotpMessage("The clipboard could not be read.");
    }
  };

  const pickPicture = async () => {
    if (picking) return;
    setPicking(true);
    try {
      const r = await pickQrFromPicture(session);
      if (r.kind === "found") takeQr(r.text);
      else if (r.kind === "none") setTotpMessage("No QR code was found in that picture.");
    } finally {
      setPicking(false);
    }
  };

  const save = async () => {
    if (saving || unavailable) return;
    // The 2FA field is applied when it loses focus; a Save pressed straight from it still uses what is typed.
    const current = totpDraft === values.totp ? values : { ...values, totp: totpDraft };
    const problem = validateItemForm(current);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await session.saveItem(current, started?.row);
      router.back();
    } catch (e) {
      setError(describeError(e));
      setSaving(false);
    }
  };

  if (id && !started) {
    return (
      <View style={{ flex: 1, padding: 24, gap: 16, backgroundColor: t.bg }}>
        <Text style={{ color: t.ink, fontSize: SIZES.text }}>This item no longer exists.</Text>
        <Button title="Back" onPress={() => router.back()} />
      </View>
    );
  }

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 14 }} keyboardShouldPersistTaps="handled">
      <Heading>{started ? "Edit item" : "New item"}</Heading>
      {unavailable && <Notice>This item was removed or is unavailable.</Notice>}
      {!started && writable.length > 1 && (
        <Choice label="Vault" value={values.vault} options={vaultChoices(writable)} onChange={(vaultId) => set({ vault: vaultId, folderId: null })} />
      )}
      {!started && writable.find((v) => v.id === values.vault)?.kind === "team" && <Notice>Everyone in this team can see it.</Notice>}
      {started && (
        <View style={{ gap: 4 }}>
          <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: "600" }}>Vault</Text>
          <Text style={{ color: t.ink, fontSize: SIZES.text }}>{started.row.vaultName}</Text>
        </View>
      )}
      {started?.row.team && <Notice>Everyone in this team can see it.</Notice>}
      <Field label="Name" value={values.name} onChangeText={(name) => set({ name })} autoCapitalize="sentences" />
      <Field label="Username" value={values.username} onChangeText={(username) => set({ username })} />
      <Field label="Password" value={values.password} onChangeText={(password) => set({ password })} secureTextEntry={!showPassword} mono />
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Button title={showPassword ? "Hide password" : "Show password"} style={{ flex: 1 }} onPress={() => setShowPassword((s) => !s)} />
        <Button title="Generate a password" style={{ flex: 1 }} onPress={() => setGenerating(true)} />
      </View>

      <View style={{ gap: 8 }}>
        <Field
          label="Two-factor secret or link"
          value={totpDraft}
          onChangeText={setTotpDraft}
          onEndEditing={() => applyTotp(totpDraft)}
          autoComplete="off"
          mono
        />
        {totpMessage && <ErrorText>{totpMessage}</ErrorText>}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Button title="Paste" style={{ flex: 1 }} onPress={() => void paste()} />
          <Button title="Scan QR code" style={{ flex: 1 }} onPress={() => router.push("/scan")} />
          <Button title="Pick a picture" style={{ flex: 1 }} busy={picking} onPress={() => void pickPicture()} />
        </View>
      </View>

      <View style={{ gap: 8 }}>
        <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: "600" }}>Websites</Text>
        {values.urls.map((u, i) => (
          <View key={i} style={{ gap: 8 }}>
            <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-end" }}>
              <View style={{ flex: 1 }}>
                <Field label={`Website ${i + 1}`} value={u.url} keyboardType="url" onChangeText={(url) => set({ urls: values.urls.map((x, j) => (j === i ? { ...x, url } : x)) })} />
              </View>
              <Button title={`Remove website ${i + 1}`} onPress={() => set({ urls: values.urls.filter((_, j) => j !== i) })} />
            </View>
            <Choice label={`Match rule ${i + 1}`} value={u.match} options={MATCH_RULES} onChange={(match) => set({ urls: values.urls.map((x, j) => (j === i ? { ...x, match } : x)) })} />
          </View>
        ))}
        <Button title="Add website" onPress={() => set({ urls: [...values.urls, { url: "", match: "host" }] })} />
      </View>

      <Field label="Notes" value={values.notes} onChangeText={(notes) => set({ notes })} multiline autoCapitalize="sentences" />

      {folders.length > 0 && <Select label="Folder" value={values.folderId} options={folderOptions} onChange={(folderId) => set({ folderId })} />}

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text style={{ color: t.ink, fontSize: SIZES.text }}>Favourite</Text>
        <Switch accessibilityLabel="Favourite" value={values.favorite} onValueChange={(favorite) => set({ favorite })} />
      </View>

      {error && <ErrorText>{error}</ErrorText>}
      <Button title="Save" primary busy={saving} disabled={unavailable} onPress={() => void save()} />
      <Button title="Cancel" disabled={saving} onPress={() => router.back()} />
      {/* Mounted only while open: closing drops the generated value with the sheet's state. */}
      {generating && (
        <Modal animationType="slide" onRequestClose={() => setGenerating(false)}>
          <ScrollView style={{ flex: 1, backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 14 }}>
            <Heading>Generate a password</Heading>
            <Generator
              onUse={(password) => {
                set({ password });
                setGenerating(false);
              }}
            />
            <Button title="Close generator" onPress={() => setGenerating(false)} />
          </ScrollView>
        </Modal>
      )}
    </ScrollView>
  );
}
