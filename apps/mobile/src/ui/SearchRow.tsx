import { useState, type ComponentRef, type ReactNode, type RefObject } from "react";
import { Pressable, TextInput, View } from "react-native";
import { BackIcon, CloseIcon, SearchIcon } from "./icons";
import { useTheme } from "./theme";

/** An icon button of the search row, 48 dp. */
export function IconButton({ label, onPress, children }: { label: string; onPress: () => void; children: ReactNode }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}>
      {children}
    </Pressable>
  );
}

/** The search field of the vault list. While searching it has a back arrow, and a clear button once something is typed. */
export function SearchRow({
  inputRef,
  value,
  placeholder,
  searching,
  onChange,
  onStart,
  onStop,
  children,
}: {
  inputRef: RefObject<ComponentRef<typeof TextInput> | null>;
  value: string;
  placeholder: string;
  searching: boolean;
  onChange: (text: string) => void;
  onStart: () => void;
  onStop: () => void;
  /** More buttons, at the end of the field. */
  children?: ReactNode;
}) {
  const t = useTheme();
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ minHeight: 48, flexDirection: "row", alignItems: "center", borderRadius: 24, borderWidth: 1.5, borderColor: focused ? t.focus : t.surface2, backgroundColor: t.surface2 }}>
      {searching ? (
        <IconButton label="Stop searching" onPress={onStop}>
          <BackIcon color={t.ink} />
        </IconButton>
      ) : (
        <View style={{ width: 48, alignItems: "center" }}>
          <SearchIcon color={t.ink2} />
        </View>
      )}
      <TextInput
        ref={inputRef}
        accessibilityLabel="Search"
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={t.ink2}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        onFocus={() => {
          setFocused(true);
          onStart();
        }}
        onBlur={() => setFocused(false)}
        style={{ flex: 1, minHeight: 48, paddingVertical: 0, paddingHorizontal: 0, color: t.ink, fontSize: 16 }}
      />
      {value !== "" && (
        <IconButton label="Clear search" onPress={() => onChange("")}>
          <CloseIcon color={t.ink2} />
        </IconButton>
      )}
      {children}
    </View>
  );
}
