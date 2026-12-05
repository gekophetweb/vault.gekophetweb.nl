/** https anywhere; http only for the local machine (credentials never travel in cleartext). */
export function isAllowedServer(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}
