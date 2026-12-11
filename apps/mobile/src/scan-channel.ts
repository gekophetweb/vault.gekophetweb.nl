/**
 * How the camera screen hands a scanned code to the item form under it. The form listens while it is open; the
 * listener answers whether it took the code (the camera screen closes) or why not (it shows that and keeps
 * scanning). Nothing is stored here: with no form open (a lock closed it) a scan goes nowhere.
 */
export type ScanAnswer = { ok: true } | { ok: false; message: string };
type Listener = (text: string) => ScanAnswer;

let listener: Listener | null = null;

/** The form starts listening. Returns the function that stops it. */
export function listenForScan(fn: Listener): () => void {
  listener = fn;
  return () => {
    if (listener === fn) listener = null;
  };
}

export function deliverScan(text: string): ScanAnswer | null {
  return listener ? listener(text) : null;
}

export const CAMERA_REASON = "To scan the 2FA QR code a site shows you";
export const CAMERA_REFUSED = "Camera access was refused. You can paste the code or pick a picture of the QR code instead.";
export const CHECK_CAMERA_REASON = "To scan the QR code the other device shows you.";
