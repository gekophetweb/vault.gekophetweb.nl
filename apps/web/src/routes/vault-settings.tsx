import { TEAM_KEY_UNTRUSTED } from "@vault/vault-client";
import { Link, useParams } from "react-router-dom";
import { useAccount, useTeams } from "../session-context";
import { DeleteTeamBlock, RenameBlock } from "./team-settings";

/** `/vaults/:id/settings`: rename or delete a personal vault. No members, invites or roles: it is only yours. */
export function VaultSettingsPage() {
  const { id } = useParams();
  const account = useAccount();
  const vault = useTeams().find((t) => t.id === id && t.kind === "personal");
  if (!account || !vault) {
    return (
      <section className="page">
        <h1>Vault not found</h1>
        <p>This vault may have been deleted.</p>
        <Link to="/vault">Back to your vault</Link>
      </section>
    );
  }
  return (
    <section className="page" key={vault.id}>
      <p>
        <Link to={{ pathname: "/vault", search: `?space=${encodeURIComponent(vault.id)}` }}>‹ {vault.name}</Link>
      </p>
      <h1>{vault.name}</h1>
      <p className="lead">A vault only you can open.</p>
      {vault.lastError &&
        (vault.lastError.code === TEAM_KEY_UNTRUSTED ? (
          <p className="notice notice-warn">{vault.lastError.message}</p>
        ) : (
          <p className="notice notice-danger">
            This vault&apos;s key could not be changed; it is tried again on every sync. {vault.lastError.message}
          </p>
        ))}
      <RenameBlock account={account} team={vault} vault />
      <DeleteTeamBlock account={account} team={vault} vault />
    </section>
  );
}
