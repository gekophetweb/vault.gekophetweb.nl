import { useEffect, useState } from "react";
import { Modal, Pressable, Text, View } from "react-native";
import { drawn, type ItemRow } from "../views";
import { useClipboard } from "./clipboard-context";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";

type Action = { label: string; run: () => void };

/**
 * One list entry: name (opens the details), username and, when the list spans vaults, the vault's name on one line, and a "⋯"
 * button for a menu that says exactly what each copy copies.
 */
export function ItemRowView({ row, showVault, onOpen }: { row: ItemRow; showVault: boolean; onOpen: () => void }) {
  const { username, password, totp } = row.payload;
  const name = drawn(row.payload.name);
  const { session } = useSession();
  const guard = useClipboard();
  const t = useTheme();
  const [menu, setMenu] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    if (note === null) return;
    const timer = setTimeout(() => setNote(null), 1500);
    return () => clearTimeout(timer);
  }, [note]);

  const copy = (what: string, value: () => string | Promise<string>, secret: boolean) => () =>
    void Promise.resolve()
      .then(value)
      .then((v) => guard.copy(v, secret))
      .then(
        () => setNote(`${what} copied`),
        () => setNote(`Can't copy the ${what.toLowerCase()}`),
      );
  const actions: Action[] = [
    ...(username ? [{ label: "Copy username", run: copy("Username", () => username, false) }] : []),
    ...(password ? [{ label: "Copy password", run: copy("Password", () => password, true) }] : []),
    ...(totp ? [{ label: "Copy 2FA code", run: copy("2FA code", async () => (await session.totp(totp)).code, true) }] : []),
  ];

  return (
    <View style={{ flexDirection: "row", alignItems: "center", minHeight: 64, borderBottomWidth: 1, borderBottomColor: t.line, backgroundColor: t.surface }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Open ${name}`} onPress={onOpen} style={{ flex: 1, paddingVertical: 12, paddingHorizontal: 16, gap: 2 }}>
        <Text testID="item-name" numberOfLines={1} style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>
          {name}
        </Text>
        {username || showVault ? (
          <View style={{ flexDirection: "row", gap: 4 }}>
            {username ? (
              <Text numberOfLines={1} style={{ flexShrink: 1, color: t.ink2, fontSize: SIZES.small }}>
                {drawn(username)}
              </Text>
            ) : null}
            {username && showVault ? (
              <Text aria-hidden style={{ color: t.ink2, fontSize: SIZES.small }}>
                ·
              </Text>
            ) : null}
            {/* A long username gives way, not the vault: that says whose item it is. */}
            {showVault ? (
              <Text testID="item-vault" numberOfLines={1} style={{ flexShrink: 0, maxWidth: username ? "60%" : "100%", color: t.ink2, fontSize: SIZES.small }}>
                {row.vaultName}
              </Text>
            ) : null}
          </View>
        ) : null}
        {note && (
          <Text accessibilityRole="alert" style={{ color: t.accent, fontSize: SIZES.small, fontWeight: "600" }}>
            {note}
          </Text>
        )}
      </Pressable>
      {actions.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`More for ${name}`}
          onPress={() => setMenu(true)}
          style={{ width: 48, minHeight: 48, alignItems: "center", justifyContent: "center" }}
        >
          <Text aria-hidden style={{ color: t.ink, fontSize: 22 }}>
            ⋯
          </Text>
        </Pressable>
      )}
      <Modal visible={menu} transparent animationType="fade" onRequestClose={() => setMenu(false)}>
        <Pressable accessibilityLabel="Close menu" onPress={() => setMenu(false)} style={{ flex: 1, justifyContent: "center", padding: 24, backgroundColor: "rgba(0,0,0,0.5)" }}>
          <View accessibilityViewIsModal style={{ borderRadius: SIZES.rLarge, padding: 16, gap: 8, backgroundColor: t.surface }}>
            <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.h2, fontWeight: "600" }}>
              {name}
            </Text>
            {actions.map((a) => (
              <Pressable
                key={a.label}
                accessibilityRole="menuitem"
                accessibilityLabel={a.label}
                onPress={() => {
                  setMenu(false);
                  a.run();
                }}
                style={{ minHeight: 48, justifyContent: "center", paddingHorizontal: 12, borderRadius: SIZES.r, borderWidth: 1, borderColor: t.line }}
              >
                <Text style={{ color: t.ink, fontSize: SIZES.text, fontWeight: "600" }}>{a.label}</Text>
              </Pressable>
            ))}
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}
