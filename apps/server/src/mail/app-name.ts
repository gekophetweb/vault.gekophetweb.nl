import type { DeviceType } from "@vault/api-client";

const NAMES: Record<DeviceType, string> = { web: "the web app", extension: "the browser extension", android: "the Android app", ios: "the iOS app" };

/** What a mail calls the app of a device. The name a device gave itself never goes into one: see notifyNewSignIn. */
export const appName = (type: string): string => (Object.hasOwn(NAMES, type) ? NAMES[type as DeviceType] : "an app");
