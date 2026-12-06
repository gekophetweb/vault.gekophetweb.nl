/** A host this phone may reach over plain http in a debug build: itself, the emulator's host, a private network. */
function isDevHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The server's origin from what the user typed: no scheme means https, any path is dropped.
 * https anywhere; http only with `allowDevHttp` (debug builds) and only to the local machine,
 * the emulator's host (10.0.2.2) or a private-network IP (spec §6).
 */
export function normalizeServer(input: string, allowDevHttp: boolean): { ok: true; origin: string } | { ok: false; message: string } {
  const text = input.trim();
  if (!text) return { ok: false, message: "Enter the server address" };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { ok: false, message: "That is not a server address" };
  }
  if (url.protocol === "https:" && url.hostname) return { ok: true, origin: url.origin };
  if (url.protocol === "http:" && allowDevHttp && isDevHost(url.hostname)) return { ok: true, origin: url.origin };
  return { ok: false, message: "Use an https:// address" };
}
