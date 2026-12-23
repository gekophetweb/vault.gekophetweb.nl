import VaultKeystore from "../../modules/vault-keystore";

/** Milliseconds since the phone started, sleep included (Android's elapsedRealtime): the auto-lock's clock. */
export const uptime = (): number => VaultKeystore.elapsedRealtime();
