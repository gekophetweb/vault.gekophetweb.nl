import { useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { FlatList, Modal, Pressable, RefreshControl, Text, View } from "react-native";
import { buildList, folderOutline, vaultLabel } from "../../src/views";
import { Button, Field, Hint, Notice } from "../../src/ui/components";
import { ItemRowView } from "../../src/ui/ItemRowView";
import { useSession } from "../../src/ui/session-context";
import { SIZES, useTheme } from "../../src/ui/theme";
import { useVaultData } from "../../src/ui/use-vault-data";
import { ConfirmTeamsBanner } from "../../src/ui/ConfirmTeamsBanner";
import { DeviceVouchBanner } from "../../src/ui/DeviceVouchBanner";
import { TeamsToCheck } from "../../src/ui/TeamsToCheck";
import { VaultSwitcher } from "../../src/ui/VaultSwitcher";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The vault list (spec §8.2): vault switcher, search, folders, the items, and what is waiting to sync. */
export default function VaultScreen() {
  // Not compiled by the React Compiler: this reads the session's data while rendering, and the compiler would cache
  // those reads on the session, so a change useVaultData re-renders for would not show.
  "use no memo";
  const { session, state } = useSession();
  const router = useRouter();
  const t = useTheme();
  const version = useVaultData();
  const [query, setQuery] = useState("");
  const [pickedFolder, setPickedFolder] = useState<{ vault: string; id: string } | null>(null);
  const [folderMenu, setFolderMenu] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const choice = state.vaultChoice;
  // Read again when the choice or the data changes (each read builds new arrays).
  const rows = useMemo(() => session.rows(choice), [session, choice, version]);
  const folders = useMemo(() => session.folders(choice), [session, choice, version]);
  const outline = useMemo(() => folderOutline(folders), [folders]);
  // A folder that is gone (deleted, another vault chosen) shows everything again.
  const isPicked = (f: { vault: string; id: string | null }) => f.id === pickedFolder?.id && f.vault === pickedFolder?.vault;
  const folder = folders.some(isPicked) ? pickedFolder : null;
  const list = useMemo(() => buildList(rows, query, folder, folders), [rows, query, folder, folders]);
  const isSelected = (o: { vault: string; id: string | null }) => (o.id === null ? folder === null : folder !== null && isPicked(o));
  const status = session.syncStatus();
  const showVault = choice === "all" || !session.vaultOptions().some((o) => o.id === choice);
  const multiVault = new Set(folders.map((f) => f.vault)).size > 1;
  /**
   * The vault of a folder, where that must be told: a team says it is one, whatever its name is, also when every folder is
   * that team's (security review 2026-12-25, seventh round).
   */
  const vaultOf = (id: string) => {
    const v = session.vaultOptions().find((x) => x.id === id);
    return v && (multiVault || v.kind === "team") ? vaultLabel(v.name, v.kind === "team") : "";
  };
  /** A folder's name, and its vault where that must be told. */
  const named = (f: { name: string; vault: string }) => [f.name, vaultOf(f.vault)].filter(Boolean).join(", ");
  const picked = folder === null ? undefined : folders.find(isPicked);
  const folderName = picked ? named(picked) : "All folders";

  const refresh = async () => {
    setRefreshing(true);
    try {
      await session.syncNow();
    } finally {
      setRefreshing(false);
    }
  };

  const header = (
    <View style={{ gap: 12, padding: 16 }}>
      {state.notice && (
        <View style={{ gap: 8 }}>
          <Notice>{state.notice}</Notice>
          <Button title="OK" onPress={() => session.dismissNotice()} />
        </View>
      )}
      <DeviceVouchBanner />
      <ConfirmTeamsBanner />
      <TeamsToCheck />
      <VaultSwitcher />
      <Button title="Add item" primary onPress={() => router.push("/item/edit")} />
      <Field label="Search" value={query} onChangeText={setQuery} placeholder="Search" returnKeyType="search" />
      {folders.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Folder: ${folderName}`}
          onPress={() => setFolderMenu(true)}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 14, borderRadius: SIZES.r, borderWidth: 1, borderColor: t.line, backgroundColor: t.surface }}
        >
          <Text style={{ color: t.ink, fontSize: SIZES.text }}>Folder: {folderName}</Text>
        </Pressable>
      )}
      {status.warnings.map((w) => (
        <Notice key={w}>{w}</Notice>
      ))}
      {(status.pending > 0 || status.rejected > 0 || status.error) && (
        <View testID="sync-status" accessibilityLiveRegion="polite">
          {/* The extension's wording: "N change(s) waiting to sync. <last error>"; the refused count is added. */}
          <Hint>
            {[
              status.pending > 0 ? `${plural(status.pending, "change", "changes")} waiting to sync.` : "",
              status.rejected > 0 ? `${plural(status.rejected, "change", "changes")} the server refused.` : "",
              status.error ?? "",
            ]
              .filter(Boolean)
              .join(" ")}
          </Hint>
        </View>
      )}
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: t.bg }}>
      <FlatList
        testID="item-list"
        data={list}
        keyExtractor={(r) => `${r.vault}:${r.id}`}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={header}
        ListEmptyComponent={
          <View style={{ padding: 24 }}>
            <Hint>{rows.length === 0 ? "No items yet." : "Nothing matches your search."}</Hint>
          </View>
        }
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} colors={[t.accent]} />}
        renderItem={({ item }) => (
          <ItemRowView row={item} showVault={showVault} onOpen={() => router.push({ pathname: "/item/[id]", params: { id: item.id, vault: item.vault } })} />
        )}
      />
      <Modal visible={folderMenu} transparent animationType="fade" onRequestClose={() => setFolderMenu(false)}>
        <Pressable accessibilityLabel="Close folders" onPress={() => setFolderMenu(false)} style={{ flex: 1, justifyContent: "center", padding: 24, backgroundColor: "rgba(0,0,0,0.5)" }}>
          <View accessibilityViewIsModal style={{ maxHeight: "80%", borderRadius: SIZES.rLarge, padding: 16, gap: 8, backgroundColor: t.surface }}>
            <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.h2, fontWeight: "600" }}>
              Folder
            </Text>
            <FlatList
              data={[{ id: null as string | null, name: "All folders", depth: 0, vault: "" }, ...outline]}
              keyExtractor={(o) => (o.id === null ? "all" : `${o.vault}:${o.id}`)}
              renderItem={({ item: o }) => (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={o.id === null ? o.name : named(o)}
                  accessibilityState={{ selected: isSelected(o) }}
                  onPress={() => {
                    setPickedFolder(o.id === null ? null : { vault: o.vault, id: o.id });
                    setFolderMenu(false);
                  }}
                  style={{ minHeight: 44, justifyContent: "center", paddingLeft: 12 + Math.min(o.depth, 12) * 16, paddingRight: 12 }}
                >
                  <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: isSelected(o) ? "700" : "400" }}>{o.name}</Text>
                  {o.id !== null && vaultOf(o.vault) !== "" && (
                    <Text style={{ color: t.ink2, fontSize: SIZES.small }}>{vaultOf(o.vault)}</Text>
                  )}
                </Pressable>
              )}
            />
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}
