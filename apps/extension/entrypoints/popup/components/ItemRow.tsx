import { generateTotp } from "@vault/core";
import type { ItemRow as Row } from "../../../src/messages";
import { CopyButton } from "./CopyButton";
import { FillControl } from "./FillControl";

/** One list entry: name (opens the details), username, optional vault name, and quick actions. */
export function ItemRow({
  row,
  showVault,
  tabId,
  suggested,
  onOpen,
  now = Date.now,
}: {
  row: Row;
  showVault: boolean;
  /** Set when the current tab is a web page: only then can anything be filled. */
  tabId: number | undefined;
  suggested: boolean;
  onOpen: () => void;
  now?: () => number;
}) {
  const { name, username, password, totp } = row.payload;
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
        {suggested && tabId !== undefined && <FillControl row={row} tabId={tabId} />}
        {password && <CopyButton label={`Copy password for ${name}`} text="Password" value={() => password} />}
        {totp && <CopyButton label={`Copy code for ${name}`} text="2FA" value={() => generateTotp(totp, now())} />}
      </div>
    </li>
  );
}
