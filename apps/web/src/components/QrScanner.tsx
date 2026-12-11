import { useEffect, useRef, useState } from "react";
import { decodeQrPixels, framePixels } from "../qr";

/** How often a camera frame is decoded; jsQR runs on the main thread, so not every frame. */
const SCAN_INTERVAL_MS = 200;

function cameraError(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Camera access was blocked. Allow it in the browser's site settings, or upload a screenshot of the QR code.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No camera was found on this device.";
  if (name === "NotReadableError") return "The camera is in use by another app.";
  return "The camera couldn't be started.";
}

/**
 * Live camera view that reports the text of the first QR code it sees. Nothing leaves the device:
 * frames are decoded in the page and the camera is switched off when this unmounts. With `continuous`
 * it keeps scanning and reports each code once per sighting (the code in view is not repeated), for
 * exports spread over several QR codes.
 */
export function QrScanner({
  onScan,
  continuous = false,
  hint = "Point the camera at the QR code the site shows.",
}: {
  onScan: (text: string) => void;
  continuous?: boolean;
  hint?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  useEffect(() => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("The camera needs a secure (HTTPS) connection and a browser that supports it.");
      return;
    }
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    let last: string | null = null;
    const canvas = document.createElement("canvas");

    const tick = () => {
      const video = videoRef.current;
      if (!live || !video) return;
      if (video.readyState >= video.HAVE_CURRENT_DATA) {
        const pixels = framePixels(video, video.videoWidth, video.videoHeight, canvas);
        const text = pixels && decodeQrPixels(pixels.data, pixels.width, pixels.height);
        if (text && !continuous) {
          live = false;
          onScanRef.current(text);
          return;
        }
        if (text && text !== last) onScanRef.current(text);
        if (text) last = text;
      }
      timer = setTimeout(tick, SCAN_INTERVAL_MS);
    };

    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })
      .then(async (s) => {
        stream = s;
        if (!live) return;
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = s;
        await video.play();
        setReady(true);
        tick();
      })
      .catch((e: unknown) => live && setError(cameraError(e)));

    return () => {
      live = false;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [continuous]);

  return (
    <div className="qr-scanner">
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : (
        <>
          <div className="qr-viewport">
            <video ref={videoRef} muted playsInline aria-label="Camera view" />
            <span className="qr-frame" aria-hidden="true" />
          </div>
          <p className="hint" aria-live="polite">
            {ready ? hint : "Starting the camera…"}
          </p>
        </>
      )}
    </div>
  );
}
