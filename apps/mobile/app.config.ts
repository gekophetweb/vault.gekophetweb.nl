import type { ConfigContext, ExpoConfig } from "expo/config";
import { versionCode } from "./plugins/version-code";

const version = "0.1.45";

// APP_VARIANT=development is set for development builds (eas.json "development", or by hand for
// `expo run:android`). Only those may talk plain http to a local dev server; release builds never do.
const isDevelopment = process.env.APP_VARIANT === "development";

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: "Vault",
  slug: "vault",
  version,
  orientation: "portrait",
  icon: "./assets/images/icon.png",
  scheme: "vault",
  userInterfaceStyle: "automatic",
  android: {
    package: "nl.gekophetweb.vault",
    versionCode: versionCode(version),
    // The cache is ciphertext, but the vault must not leave the phone through Android backups either.
    // Android 12 and later also need the rules of plugins/with-no-transfer.
    allowBackup: false,
    permissions: ["CAMERA", "USE_BIOMETRIC"],
    blockedPermissions: [
      "android.permission.RECORD_AUDIO",
      "android.permission.READ_EXTERNAL_STORAGE",
      "android.permission.WRITE_EXTERNAL_STORAGE",
      "android.permission.SYSTEM_ALERT_WINDOW",
      "android.permission.VIBRATE",
      // Photo access and the screenshot listener (expo-screen-capture asks for both; the app no longer ships
      // it). READ_MEDIA_IMAGES falls under Play's photo-permission policy. USE_FINGERPRINT stays: on API 24-27
      // androidx.biometric needs it (spec §9).
      "android.permission.READ_MEDIA_IMAGES",
      "android.permission.DETECT_SCREEN_CAPTURE",
    ],
    adaptiveIcon: {
      // The web app's favicon teal. The images come from scripts/make-icons.mjs.
      backgroundColor: "#1F5C52",
      foregroundImage: "./assets/images/android-icon-foreground.png",
      backgroundImage: "./assets/images/android-icon-background.png",
      monochromeImage: "./assets/images/android-icon-monochrome.png",
    },
    predictiveBackGestureEnabled: false,
  },
  plugins: [
    "expo-router",
    // FLAG_SECURE from the first frame (spec §8.9). This plugin is the only screen guard.
    "./plugins/with-flag-secure",
    // No other app's screen in the vault's task (Android 7 to 10).
    "./plugins/with-own-task",
    // Nor in phone-to-phone transfers.
    "./plugins/with-no-transfer",
    // Refuses a release build signed with the public debug key; assembleRelease also writes
    // releases/vault-<version>.apk (tracked in git).
    "./plugins/with-versioned-apk",
    // The camera is for the 2FA QR code only: no microphone. The picture picker is the system photo picker.
    ["expo-camera", { cameraPermission: "To scan the 2FA QR code a site shows you", recordAudioAndroid: false }],
    [
      "expo-splash-screen",
      {
        backgroundColor: "#1F5C52",
        image: "./assets/images/splash-icon.png",
        imageWidth: 80,
      },
    ],
    [
      "expo-build-properties",
      {
        // The main manifest: release builds allow cleartext to no host. Debug builds get Metro's own
        // debug manifest on top, which allows it for the dev server.
        android: { usesCleartextTraffic: false },
      },
    ],
  ],
  experiments: {
    typedRoutes: true,
    reactCompiler: true,
  },
  extra: {
    devHttp: isDevelopment,
  },
});
