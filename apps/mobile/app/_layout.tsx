import Constants from "expo-constants";
import * as Device from "expo-device";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { ActivityIndicator, View } from "react-native";
import { createClipboardGuard } from "../src/platform/expo-clipboard";
import { ExpoFs } from "../src/platform/expo-fs";
import { ExpoSecrets } from "../src/platform/expo-secrets";
import { uptime } from "../src/platform/uptime";
import { FileSettings } from "../src/platform/settings";
import { rotateSignKeyFromEnv } from "../src/rotate-sign-key";
import { MobileSession } from "../src/session";
import { FileVaultStorage } from "../src/storage";
import { AppShell } from "../src/ui/app-shell";
import { useSession } from "../src/ui/session-context";
import { useTheme } from "../src/ui/theme";

// One session for the whole app, built on first use (not per render: a re-render must not open a second
// session on the same files).
let appSession: MobileSession | null = null;
function getSession(): MobileSession {
  if (!appSession) {
    const fs = new ExpoFs();
    appSession = new MobileSession({
      storage: new FileVaultStorage(fs, `${fs.documentRoot}/vault`),
      secrets: new ExpoSecrets(),
      settings: new FileSettings(fs, `${fs.documentRoot}/settings.json`),
      deviceName: Device.modelName ?? "Android phone",
      uptime,
      allowDevHttp: Constants.expoConfig?.extra?.devHttp === true,
      // Written out in full: Expo inlines EXPO_PUBLIC_ variables only for literal `process.env.NAME` reads.
      rotateSignKey: rotateSignKeyFromEnv(process.env.EXPO_PUBLIC_ROTATE_SIGN_KEY),
    });
  }
  return appSession;
}

// One guard too: it remembers the secret it put on the clipboard.
let appGuard: ReturnType<typeof createClipboardGuard> | null = null;
function getGuard() {
  appGuard ??= createClipboardGuard();
  return appGuard;
}

export default function RootLayout() {
  return (
    <AppShell session={getSession()} guard={getGuard()}>
      <Routes />
      <StatusBar style="auto" />
    </AppShell>
  );
}

/** The phase decides which screens exist: a guard that turns false sends the user to the first one left. */
function Routes() {
  const { state } = useSession();
  const t = useTheme();
  if (state.phase === "loading") {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: t.bg }}>
        <ActivityIndicator color={t.accent} size="large" />
      </View>
    );
  }
  return (
    <Stack
      screenOptions={{
        headerShown: false,
        headerStyle: { backgroundColor: t.surface },
        headerTitleStyle: { color: t.ink },
        headerTintColor: t.ink,
        contentStyle: { backgroundColor: t.bg },
      }}
    >
      <Stack.Protected guard={state.phase === "anon"}>
        <Stack.Screen name="sign-in" />
      </Stack.Protected>
      <Stack.Protected guard={state.phase === "locked"}>
        <Stack.Screen name="unlock" />
      </Stack.Protected>
      <Stack.Protected guard={state.phase === "unlocked"}>
        <Stack.Screen name="(vault)" />
        <Stack.Screen name="item/[id]" options={{ headerShown: true, title: "Item" }} />
        {/* The form and the camera hold a decrypted draft: under this guard a lock unmounts them. */}
        <Stack.Screen name="item/edit" options={{ headerShown: true, title: "Item" }} />
        <Stack.Screen name="scan" options={{ headerShown: true, title: "Scan QR code" }} />
        <Stack.Screen name="team-check" options={{ headerShown: true, title: "Check with an admin" }} />
        {/* A name and a master password are typed here: under this guard a lock unmounts them. */}
        <Stack.Screen name="space-new" options={{ headerShown: true, title: "New" }} />
        <Stack.Screen name="space-settings" options={{ headerShown: true, title: "Vault settings" }} />
        <Stack.Screen name="feedback" options={{ headerShown: true, title: "Send feedback" }} />
        {/* The crypto self-test is a developer tool: release builds have no route to it. */}
        <Stack.Protected guard={__DEV__}>
          <Stack.Screen name="self-test" options={{ headerShown: true, title: "Crypto self-test" }} />
        </Stack.Protected>
      </Stack.Protected>
    </Stack>
  );
}
