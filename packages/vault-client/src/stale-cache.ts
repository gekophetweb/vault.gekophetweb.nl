/** Code of the error an unlock throws when the cached account no longer matches the server's. */
export const PASSWORD_CHANGED_ELSEWHERE = "password_changed_elsewhere";
export const PASSWORD_CHANGED_MESSAGE = "Your master password or your vault's encryption key was changed on another device. Sign in again.";

/** How long an unlock waits for the server before going ahead on the cache alone. */
export const STALE_CHECK_MS = 4000;

/**
 * After the cached account opened with a password: true when the server is reachable and its salt for this email is
 * not the cached one. The master password then changed elsewhere (or the account is gone), and the old password must
 * not keep opening this device. Offline, slow or failing, the cache stands (false): offline unlock keeps working.
 */
export async function cacheIsStale(
  api: { prelogin(req: { email: string }): Promise<{ salt: string }> },
  email: string | null,
  cachedSalt: string,
  timeoutMs = STALE_CHECK_MS,
): Promise<boolean> {
  if (!email) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const pre = await Promise.race([api.prelogin({ email }).catch(() => null), late]);
    return pre !== null && pre.salt !== cachedSalt;
  } finally {
    clearTimeout(timer);
  }
}
