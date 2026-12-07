import { scanFromURLAsync } from "expo-camera";
import * as ImagePicker from "expo-image-picker";
import { ExpoFs } from "../platform/expo-fs";
import type { MobileSession } from "../session";

export type PictureScan = { kind: "found"; text: string } | { kind: "none" } | { kind: "cancelled" };

/**
 * The user picks a picture (a screenshot of the QR code a site shows) with the system photo picker, which needs no
 * storage permission, and the QR code in it is read. The picker takes the app to the background: the session is
 * told to keep the auto-lock clock still until the picker is back, however it ends. The picker's copy of the
 * picture is deleted once read.
 */
export async function pickQrFromPicture(session: MobileSession): Promise<PictureScan> {
  const release = session.holdForSystemUi();
  let uri: string | null = null;
  try {
    const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsMultipleSelection: false, quality: 1 });
    uri = picked.canceled ? null : (picked.assets[0]?.uri ?? null);
    if (!uri) return { kind: "cancelled" };
    const found = await scanFromURLAsync(uri, ["qr"]);
    const text = found.find((r) => r.data)?.data;
    return text ? { kind: "found", text } : { kind: "none" };
  } catch {
    return { kind: "none" };
  } finally {
    release();
    if (uri) void new ExpoFs().remove(uri).catch(() => undefined);
  }
}
