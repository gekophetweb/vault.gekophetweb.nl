import type * as S from "@vault/api-client";
import type { folders, items } from "../db/schema.js";

export type ItemRow = typeof items.$inferSelect;
export type FolderRow = typeof folders.$inferSelect;

/** Wire shape of a row of any space; the space itself is never part of it. */
export const itemDto = (r: ItemRow): S.ItemDto => ({
  id: r.id,
  folderId: r.folderId,
  wrappedItemKey: r.wrappedItemKey,
  payloadEnc: r.payloadEnc,
  revision: r.revision,
  updatedAt: r.updatedAt.toISOString(),
  deletedAt: r.deletedAt?.toISOString() ?? null,
});
export const folderDto = (r: FolderRow): S.FolderDto => ({
  id: r.id,
  parentId: r.parentId,
  nameEnc: r.nameEnc,
  revision: r.revision,
  updatedAt: r.updatedAt.toISOString(),
  deletedAt: r.deletedAt?.toISOString() ?? null,
});
