import jsQR from "jsqr";
import { parseTotpInput, type TotpConfig } from "@vault/core";

/** Larger images are scaled down before decoding: a QR code stays readable and jsQR stays fast. */
const MAX_DECODE_SIDE = 1600;

/** Reads a QR code from raw pixels; null when there is none. Tries dark-on-light and light-on-dark. */
export function decodeQrPixels(data: Uint8ClampedArray, width: number, height: number): string | null {
  return jsQR(data, width, height, { inversionAttempts: "attemptBoth" })?.data ?? null;
}

/** Draws a frame (image, bitmap or video) to a canvas, scaled to fit, and returns its pixels. */
export function framePixels(
  source: CanvasImageSource,
  width: number,
  height: number,
  canvas: HTMLCanvasElement = document.createElement("canvas"),
): ImageData | null {
  if (!width || !height) return null;
  const scale = Math.min(1, MAX_DECODE_SIDE / Math.max(width, height));
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/** Reads a QR code from an image file (upload, drop or paste); null when there is none. */
export async function decodeQrImage(blob: Blob): Promise<string | null> {
  const bitmap = await createImageBitmap(blob);
  try {
    const pixels = framePixels(bitmap, bitmap.width, bitmap.height);
    return pixels ? decodeQrPixels(pixels.data, pixels.width, pixels.height) : null;
  } finally {
    bitmap.close();
  }
}

export type QrTotpResult = { ok: true; config: TotpConfig } | { ok: false; error: string };

/** Turns the text of a scanned QR code into a TOTP config, or a message saying why it can't be one. */
export function totpFromQrText(text: string): QrTotpResult {
  const s = text.trim();
  if (/^otpauth-migration:/i.test(s)) {
    return {
      ok: false,
      error: "That's a Google Authenticator export code. Bring its accounts in with Import instead.",
    };
  }
  if (/^otpauth:\/\/hotp\//i.test(s)) {
    return { ok: false, error: "That QR code is for counter-based (HOTP) codes, which aren't supported." };
  }
  if (!/^otpauth:/i.test(s)) return { ok: false, error: "That QR code isn't a two-factor setup code." };
  try {
    return { ok: true, config: parseTotpInput(s) };
  } catch {
    return { ok: false, error: "That QR code has a two-factor link this vault can't read." };
  }
}
