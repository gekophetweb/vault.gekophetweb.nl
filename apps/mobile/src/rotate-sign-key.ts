/**
 * Whether this build replaces the signing key with the account key: yes, unless the variable is `0` or `false`.
 * Off, a stolen old account key keeps its signing key valid.
 */
export function rotateSignKeyFromEnv(value: string | undefined): boolean {
  return value !== "0" && value !== "false";
}
