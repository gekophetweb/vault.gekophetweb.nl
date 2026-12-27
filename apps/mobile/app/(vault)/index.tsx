import { useNavigation, useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { BackHandler, FlatList, Keyboard, KeyboardAvoidingView, Modal, Pressable, RefreshControl, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { buildList, folderOutline, vaultLabel } from "../../src/views";
import { Button, Hint, Notice } from "../../src/ui/components";
import { HeaderActions } from "../../src/ui/HeaderActions";
import { CloseIcon, FolderIcon, PlusIcon } from "../../src/ui/icons";
import { ItemRowView } from "../../src/ui/ItemRowView";
import { IconButton, SearchRow } from "../../src/ui/SearchRow";
import { useSession } from "../../src/ui/session-context";
import { SIZES, useTheme } from "../../src/ui/theme";
import { useVaultData } from "../../src/ui/use-vault-data";
import { ConfirmTeamsBanner } from "../../src/ui/ConfirmTeamsBanner";
import { DeviceVouchBanner } from "../../src/ui/DeviceVouchBanner";
import { RefusedChanges } from "../../src/ui/RefusedChanges";
import { TeamsToCheck } from "../../src/ui/TeamsToCheck";
import { chosenVault, VaultPicker } from "../../src/ui/VaultPicker";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Room under the last row, so the + button covers none. */
const ADD_ROOM = 88;

/**
 * The vault list (spec §8.2, and the compact list design of 2026-12-26): the vault picker as the title, search, folders, the
 * items, and what is waiting to sync. While searching only the search row stays above the results.
 */
export default function VaultScreen() {
  // Not compiled by the React Compiler: this reads the session's data while rendering, and the compiler would cache
  // those reads on the session, so a change useVaultData re-renders for would not show.
  "use no memo";
  const { session, state } = useSession();
  const router = useRouter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const version = useVaultData();
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const searchInput = useRef<ComponentRef<typeof TextInput>>(null);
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

  const stopSearching = () => {
    setQuery("");
    setSearching(false);
    searchInput.current?.blur();
  };
  useEffect(() => {
    if (!searching) return;
    // Android keeps the field focused when its keyboard closes: without this, tapping it again would start nothing.
    const hide = Keyboard.addListener("keyboardDidHide", () => {
      searchInput.current?.blur();
      if (query === "") setSearching(false);
    });
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      // This screen stays mounted under an open item and behind the other tabs: there, back is not ours.
      if (!navigation.isFocused()) return false;
      stopSearching();
      return true;
    });
    return () => {
      hide.remove();
      back.remove();
    };
  }, [searching, query, navigation]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await session.syncNow();
    } finally {
      setRefreshing(false);
    }
  };

  const syncLine = [
    // The extension's wording: "N change(s) waiting to sync. <last error>"; the refused count is added.
    status.pending > 0 ? `${plural(status.pending, "change", "changes")} waiting to sync.` : "",
    status.rejected > 0 ? `${plural(status.rejected, "change", "changes")} the server refused.` : "",
    status.error ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  // Whether anything below has something to say: without it the notices take no room, padding included.
  const hasNotices =
    !!state.notice ||
    session.deviceUnvouched() ||
    session.teamsToConfirm().length > 0 ||
    session.mismatchedTeams().length > 0 ||
    session.teamsToCheck().length > 0 ||
    session.teamsAwaitingReconfirm().length > 0 ||
    status.warnings.length > 0 ||
    syncLine !== "";
  const notices =
    searching || !hasNotices ? undefined : (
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
        {status.warnings.map((w) => (
          <Notice key={w}>{w}</Notice>
        ))}
        {syncLine !== "" && (
          <View testID="sync-status" accessibilityLiveRegion="polite">
            <Hint>{syncLine}</Hint>
          </View>
        )}
        <RefusedChanges />
      </View>
    );
  const vault = chosenVault(session.vaultOptions(), choice);

  return (
    // The app draws edge to edge, so Android doesn't shrink the window for the keyboard: this ends the list at it.
    <KeyboardAvoidingView testID="vault-screen" behavior="padding" style={{ flex: 1, backgroundColor: t.bg }}>
      <View style={{ paddingTop: insets.top, backgroundColor: t.surface, borderBottomWidth: 1, borderBottomColor: t.line }}>
        {!searching && (
          <View style={{ minHeight: 56, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <VaultPicker />
            <HeaderActions />
          </View>
        )}
        <View style={{ paddingHorizontal: 12, paddingTop: searching ? 4 : 0, paddingBottom: searching ? 4 : 8 }}>
          <SearchRow
            inputRef={searchInput}
            value={query}
            placeholder={vault.id === "all" ? "Search all vaults" : `Search ${vault.label}`}
            searching={searching}
            onChange={setQuery}
            onStart={() => setSearching(true)}
            onStop={stopSearching}
          >
            {folders.length > 0 && !picked && (
              <IconButton label="Folder: All folders" onPress={() => setFolderMenu(true)}>
                <FolderIcon color={t.ink2} />
              </IconButton>
            )}
          </SearchRow>
        </View>
        {/* A folder that filters the list is named in full: a filter must not be on unseen. */}
        {picked && (
          <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: 16, paddingRight: 12, backgroundColor: t.accentSoft }}>
            <Pressable accessibilityRole="button" accessibilityLabel={`Folder: ${named(picked)}`} onPress={() => setFolderMenu(true)} style={{ flex: 1, minHeight: 48, justifyContent: "center" }}>
              <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>Folder: {named(picked)}</Text>
            </Pressable>
            <IconButton label="Show all folders" onPress={() => setPickedFolder(null)}>
              <CloseIcon color={t.ink} />
            </IconButton>
          </View>
        )}
      </View>
      <FlatList
        testID="item-list"
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: searching ? 0 : ADD_ROOM }}
        data={list}
        keyExtractor={(r) => `${r.vault}:${r.id}`}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={notices}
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
      {!searching && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Add item"
          onPress={() => router.push("/item/edit")}
          style={({ pressed }) => ({ position: "absolute", right: 16, bottom: 16, width: 56, height: 56, borderRadius: SIZES.rLarge, alignItems: "center", justifyContent: "center", backgroundColor: t.accent, elevation: 4, opacity: pressed ? 0.85 : 1 })}
        >
          <PlusIcon color={t.accentInk} />
        </Pressable>
      )}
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
    </KeyboardAvoidingView>
  );
}
