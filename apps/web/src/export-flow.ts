import type { ExportData } from "@vault/core";
import type { Vault } from "@vault/vault-client";

/** Every live item (conflict copies included) and live folder, as plaintext. Trash is left out. */
export function collectExport(vault: Pick<Vault, "items" | "folders">): ExportData {
  const folders = vault.folders().filter((f) => f.deletedAt === null);
  const live = new Set(folders.map((f) => f.id));
  const parent = (id: string | null) => (id !== null && live.has(id) ? id : null);
  return {
    folders: folders.map((f) => ({ id: f.id, name: f.name, parentId: parent(f.parentId) })),
    items: vault
      .items()
      .filter((i) => i.deletedAt === null)
      .map((i) => ({ id: i.id, folderId: parent(i.folderId), payload: i.payload })),
  };
}

/** `vault-export-YYYY-MM-DD.json` (the local date), with the team's or vault's name in it unless it is My vault. */
export function exportFileName(ext: "json" | "csv", now: Date = new Date(), name: string | null = null): string {
  // Letters and digits only: a team's name comes from its admins and mustn't shape a path or an extension.
  const slug = (name ?? "").normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 40);
  const p = (n: number) => String(n).padStart(2, "0");
  return `vault-export-${slug && `${slug}-`}${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}.${ext}`;
}

export type Download = (fileName: string, text: string, mime: string) => void;

/** Saves text as a file through a Blob (nothing is sent anywhere). */
export const downloadFile: Download = (fileName, text, mime) => {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
};
