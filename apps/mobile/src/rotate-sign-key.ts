/** Whether this build replaces the signing key with the account key: only with the variable as `1` or `true`. */
export function rotateSignKeyFromEnv(value: string | undefined): boolean {
  return value === "1" || value === "true";
}
