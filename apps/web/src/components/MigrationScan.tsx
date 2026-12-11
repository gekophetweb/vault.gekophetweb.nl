import { useRef, useState } from "react";
import { readMigrationBatch, type MigrationBatch } from "@vault/core";
import { decodeQrImage } from "../qr";
import { QrScanner } from "./QrScanner";

type Scanned = { link: string; batch: MigrationBatch };

/** "Code 2 of 3" when the export has several codes, else "Code". */
const codeName = (b: MigrationBatch) => (b.size > 1 ? `Code ${b.index + 1} of ${b.size}` : "Code");

/** How many codes of each export are still missing, summed. */
export function missingCodes(scanned: Scanned[]): number {
  const groups = new Map<number, { size: number; have: Set<number> }>();
  for (const { batch } of scanned) {
    const g = groups.get(batch.id) ?? { size: batch.size, have: new Set<number>() };
    g.have.add(batch.index);
    groups.set(batch.id, g);
  }
  let missing = 0;
  for (const g of groups.values()) missing += Math.max(0, g.size - g.have.size);
  return missing;
}

/**
 * Collects Google Authenticator export QR codes (camera or screenshots) until the user continues. A large export is
 * spread over several codes; each is kept once and the count says which are still missing.
 */
export function MigrationScan({ onContinue, disabled }: { onContinue: (links: string[]) => void; disabled?: boolean }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [scanned, setScanned] = useState<Scanned[]>([]);
  const [scanning, setScanning] = useState(false);
  const [reading, setReading] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);

  /** Adds one scanned text; returns the note to show. */
  const add = (text: string, list: Scanned[]): { list: Scanned[]; text: string; error: boolean } => {
    const link = text.trim();
    if (!/^otpauth-migration:/i.test(link)) {
      const what = /^otpauth:/i.test(link)
        ? "That QR code sets up a single account, not a Google Authenticator export. Add it to an item from the item's page."
        : "That QR code isn't a Google Authenticator export.";
      return { list, text: what, error: true };
    }
    const batch = readMigrationBatch(link);
    if (!batch) return { list, text: "That export QR code couldn't be read. Try again with a sharper picture.", error: true };
    const dup = list.find((s) => s.link === link || (s.batch.id === batch.id && s.batch.index === batch.index && s.batch.size === batch.size));
    if (dup) return { list, text: `${codeName(batch)} was already scanned.`, error: false };
    const next = [...list, { link, batch }];
    const left = missingCodes(next);
    return { list: next, text: `${codeName(batch)} scanned.${left > 0 ? ` Show the next one (${left} to go).` : ""}`, error: false };
  };

  // The list as of the last scan: camera callbacks and image reads can land between renders.
  const listRef = useRef<Scanned[]>([]);
  const fromTexts = (texts: string[]) => {
    let list = listRef.current;
    let last: { text: string; error: boolean } | null = null;
    for (const t of texts) {
      const r = add(t, list);
      list = r.list;
      last = { text: r.text, error: r.error };
    }
    listRef.current = list;
    setScanned(list);
    setNote(last);
    if (list.length > 0 && missingCodes(list) === 0) setScanning(false);
  };

  const fromImages = async (files: File[]) => {
    setReading(true);
    setNote(null);
    try {
      const texts: string[] = [];
      let unreadable = 0;
      for (const f of files) {
        const text = await decodeQrImage(f).catch(() => null);
        if (text) texts.push(text);
        else unreadable++;
      }
      if (texts.length) fromTexts(texts);
      if (unreadable) {
        setNote({
          text: `No QR code was found in ${unreadable === 1 ? "one image" : `${unreadable} images`}. Try a sharper or tighter crop.`,
          error: true,
        });
      }
    } finally {
      setReading(false);
    }
  };

  const missing = missingCodes(scanned);
  const sorted = [...scanned].sort((a, b) => a.batch.id - b.batch.id || a.batch.index - b.batch.index);

  return (
    <div
      className="field migration-scan"
      onPaste={(e) => {
        const images = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
        if (images.length) {
          e.preventDefault();
          void fromImages(images);
        } else {
          const text = e.clipboardData.getData("text");
          if (/otpauth-migration:/i.test(text)) {
            e.preventDefault();
            fromTexts(text.split(/\s+/).filter((t) => /^otpauth-migration:/i.test(t)));
          }
        }
      }}
    >
      <span className="label">Export QR code</span>
      <p className="hint">
        In Google Authenticator, open the menu, choose <strong>Transfer accounts</strong> → <strong>Export accounts</strong>, then
        scan the code it shows, or upload or paste a screenshot of it. Codes are read on this device.
      </p>
      <div className="actions actions-tight">
        <button
          type="button"
          className="btn btn-small"
          aria-pressed={scanning}
          disabled={disabled}
          onClick={() => {
            setNote(null);
            setScanning((s) => !s);
          }}
        >
          {scanning ? "Stop scanning" : "Scan with camera"}
        </button>
        <button type="button" className="btn btn-small" disabled={disabled || reading} onClick={() => fileRef.current?.click()}>
          {reading ? "Reading images…" : "Upload screenshots"}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          aria-label="Export QR code images"
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            if (files.length) void fromImages(files);
          }}
        />
      </div>
      {scanning && (
        <QrScanner continuous onScan={(t) => fromTexts([t])} hint="Point the camera at the export QR code. Several codes? Show them one after another." />
      )}
      {note && (
        <p className={note.error ? "field-error" : "hint"} role={note.error ? "alert" : "status"}>
          {note.text}
        </p>
      )}
      {scanned.length > 0 && (
        <>
          <ul className="scan-list" aria-label="Scanned codes">
            {sorted.map((s) => (
              <li key={s.link}>{codeName(s.batch)} ✓</li>
            ))}
          </ul>
          {missing > 0 && (
            <p className="notice notice-warn">
              {missing === 1 ? "One code of this export is" : `${missing} codes of this export are`} not scanned yet. You can
              go on without {missing === 1 ? "it" : "them"}, but {missing === 1 ? "its" : "their"} accounts won&apos;t be
              imported.
            </p>
          )}
          <div className="actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={disabled}
              onClick={() => {
                setScanning(false);
                onContinue(sorted.map((s) => s.link));
              }}
            >
              Continue
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => {
                listRef.current = [];
                setScanned([]);
                setNote(null);
              }}
            >
              Start over
            </button>
          </div>
        </>
      )}
    </div>
  );
}
