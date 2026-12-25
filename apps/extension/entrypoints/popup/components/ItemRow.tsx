import { useEffect, useState } from "react";
import { generateTotp, type ItemPayload } from "@vault/core";
import { send, type ItemRow as FullRow, type ListRow as Row } from "../../../src/messages";
import { copyText } from "./CopyButton";
import { FillControl } from "./FillControl";
import { RowMenu, type MenuAction } from "./RowMenu";

/**
 * One list entry: name (opens the details), username, optional vault name, Fill (whenever the tab is
 * a web page) and a "⋯" menu that says exactly what each copy copies.
 */
export function ItemRow({
  row,
  showVault,
  tabId,
  onOpen,
  onEdit,
  now = Date.now,
}: {
  row: Row;
  showVault: boolean;
  /** Set when the current tab is a web page: only then can anything be filled. */
  tabId: number | undefined;
  onOpen: () => void;
  onEdit: () => void;
  now?: () => number;
}) {
  const { name, username, password, totp } = row;
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    if (note === null) return;
    const t = setTimeout(() => setNote(null), 1500);
    return () => clearTimeout(t);
  }, [note]);

  // The list holds no secrets, and only the start of a long name: what is copied comes from the item itself.
  const copy = (what: string, value: (p: ItemPayload) => string | Promise<string> | undefined) => () =>
    void copyText(async () => {
      const full = await send<FullRow | null>({ type: "item", vault: row.vault, id: row.id });
      const text = full && (await value(full.payload));
      if (!text) throw new Error("gone");
      return text;
    }).then((ok) => setNote(ok ? `${what} copied` : `Can't copy the ${what.toLowerCase()}`));
  const actions: MenuAction[] = [
    ...(username ? [{ label: "Copy username", run: copy("Username", (p) => p.username) }] : []),
    ...(password ? [{ label: "Copy password", run: copy("Password", (p) => p.password) }] : []),
    ...(totp ? [{ label: "Copy 2FA code", run: copy("2FA code", (p) => p.totp && generateTotp(p.totp, now())) }] : []),
    { label: "Edit", run: onEdit },
  ];

  return (
    <li className="row">
      <div className="row-text">
        <button type="button" className="row-open" onClick={onOpen}>
          <span className="row-name">{name}</span>
        </button>
        {username && <span className="row-user">{username}</span>}
        {showVault && <span className="row-vault">{row.vaultName}</span>}
      </div>
      <div className="row-actions">
        {note && (
          <span className="row-note" role="status">
            {note}
          </span>
        )}
        {tabId !== undefined && <FillControl row={row} tabId={tabId} />}
        <RowMenu label={`More for ${name}`} actions={actions} />
      </div>
    </li>
  );
}
