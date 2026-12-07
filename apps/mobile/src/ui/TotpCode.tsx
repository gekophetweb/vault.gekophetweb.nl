import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { TotpConfig } from "@vault/core";
import { CopyButton } from "./CopyButton";
import { useSession } from "./session-context";
import { SIZES, useTheme } from "./theme";

/** "123 456": two groups, so it is easy to read out and type. */
function grouped(code: string): string {
  const half = Math.ceil(code.length / 2);
  return `${code.slice(0, half)} ${code.slice(half)}`;
}

/**
 * The live one-time code with the seconds left, made again every second by the session (which holds the TOTP
 * code, never the screen). The secret is in memory only: it is never rendered.
 */
export function TotpCode({ config }: { config: TotpConfig }) {
  const { session } = useSession();
  const t = useTheme();
  const [tick, setTick] = useState(0);
  const [current, setCurrent] = useState<{ code: string; remaining: number } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let live = true;
    session.totp(config).then(
      (c) => {
        if (!live) return;
        setCurrent(c);
        setFailed(false);
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [session, config, tick]);

  if (failed) return <Text style={{ color: t.danger, fontSize: SIZES.text }}>This two-factor secret is not valid.</Text>;
  const ending = current !== null && current.remaining <= 5;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <Text testID="totp-code" style={{ color: ending ? t.warn : t.ink, fontSize: SIZES.h1, fontFamily: "monospace", fontWeight: "600", letterSpacing: 1 }}>
        {current ? grouped(current.code) : "••• •••"}
      </Text>
      {current && (
        <Text accessibilityLabel={`${current.remaining} seconds left`} style={{ color: ending ? t.warn : t.ink2, fontSize: SIZES.small }}>
          {current.remaining}s
        </Text>
      )}
      <CopyButton label="Copy code" secret disabled={current === null} value={async () => (await session.totp(config)).code} />
    </View>
  );
}
