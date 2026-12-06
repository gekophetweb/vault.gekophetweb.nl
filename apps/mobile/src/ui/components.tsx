import { useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import { SIZES, useTheme } from "./theme";

/** A screen: themed background, scrolls when the keyboard takes the room. */
export function Screen({ children }: { children: ReactNode }) {
  const t = useTheme();
  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: t.bg }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <ScrollView contentContainerStyle={styles.screen} keyboardShouldPersistTaps="handled">
        {children}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

export function Heading({ children }: { children: ReactNode }) {
  const t = useTheme();
  return (
    <Text accessibilityRole="header" style={{ color: t.ink, fontSize: SIZES.h1, fontWeight: "600" }}>
      {children}
    </Text>
  );
}

export function Hint({ children }: { children: ReactNode }) {
  const t = useTheme();
  return <Text style={{ color: t.ink2, fontSize: SIZES.small }}>{children}</Text>;
}

export function Notice({ children }: { children: ReactNode }) {
  const t = useTheme();
  return (
    <View style={[styles.box, { backgroundColor: t.warnSoft }]}>
      <Text style={{ color: t.warn, fontSize: SIZES.text }}>{children}</Text>
    </View>
  );
}

export function ErrorText({ children }: { children: ReactNode }) {
  const t = useTheme();
  return (
    <View accessibilityRole="alert" style={[styles.box, { backgroundColor: t.dangerSoft }]}>
      <Text style={{ color: t.danger, fontSize: SIZES.text }}>{children}</Text>
    </View>
  );
}

type FieldProps = Omit<TextInputProps, "style"> & { label: string; mono?: boolean };

export function Field({ label, mono, ...input }: FieldProps) {
  const t = useTheme();
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: "600" }}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        placeholderTextColor={t.ink2}
        autoCapitalize="none"
        autoCorrect={false}
        {...input}
        onFocus={(e) => {
          setFocused(true);
          input.onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          input.onBlur?.(e);
        }}
        style={[
          styles.input,
          { color: t.ink, backgroundColor: t.surface, borderColor: focused ? t.focus : t.line },
          mono && { fontFamily: "monospace" },
        ]}
      />
    </View>
  );
}

export function Button({
  title,
  onPress,
  primary,
  busy,
  disabled,
  style,
}: {
  title: string;
  onPress: () => void;
  primary?: boolean;
  busy?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  const off = disabled || busy;
  const fg = primary ? t.accentInk : t.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: !!off, busy: !!busy }}
      disabled={off}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: primary ? t.accent : t.surface, borderColor: primary ? t.accent : t.line, opacity: off ? 0.6 : pressed ? 0.85 : 1 },
        style,
      ]}
    >
      {busy ? <ActivityIndicator color={fg} /> : null}
      <Text style={{ color: fg, fontSize: SIZES.text, fontWeight: "600" }}>{title}</Text>
    </Pressable>
  );
}

/** Text that opens a web page. */
export function LinkText({ title, onPress }: { title: string; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={title} onPress={onPress} hitSlop={8}>
      <Text style={{ color: t.accent, fontSize: SIZES.text, textDecorationLine: "underline" }}>{title}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flexGrow: 1, justifyContent: "center", padding: 24, gap: 16 },
  box: { borderRadius: SIZES.rSmall, padding: 12 },
  input: { borderWidth: 1.5, borderRadius: SIZES.rSmall, paddingHorizontal: 12, paddingVertical: 10, fontSize: SIZES.text },
  button: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: SIZES.r,
    paddingHorizontal: 16,
  },
});
