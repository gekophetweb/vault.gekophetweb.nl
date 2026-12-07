import { useEffect, useState } from "react";
import { Pressable, Text } from "react-native";
import { useClipboard } from "./clipboard-context";
import { SIZES, useTheme } from "./theme";

/**
 * A small button that copies `value()` through the clipboard guard, then shows "Copied" or "Can't copy" for a
 * moment. `secret`: marked sensitive and cleared after 30 s. `value` may be async (a TOTP code is made on press).
 */
export function CopyButton({
  label,
  value,
  secret,
  disabled,
}: {
  /** The accessible name, e.g. "Copy password". */
  label: string;
  value: () => string | Promise<string>;
  secret: boolean;
  disabled?: boolean;
}) {
  const guard = useClipboard();
  const t = useTheme();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(timer);
  }, [state]);
  const press = async () => {
    try {
      await guard.copy(await value(), secret);
      setState("copied");
    } catch {
      setState("failed");
    }
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={() => void press()}
      hitSlop={6}
      style={{ minHeight: 40, minWidth: 64, alignItems: "center", justifyContent: "center", paddingHorizontal: 12, borderRadius: SIZES.rSmall, borderWidth: 1, borderColor: t.line, backgroundColor: t.surface, opacity: disabled ? 0.5 : 1 }}
    >
      <Text style={{ color: t.ink, fontSize: SIZES.small, fontWeight: "600" }}>{state === "copied" ? "Copied" : state === "failed" ? "Can't copy" : "Copy"}</Text>
    </Pressable>
  );
}
