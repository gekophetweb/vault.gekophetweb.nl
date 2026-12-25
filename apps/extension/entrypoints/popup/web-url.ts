import { hidesHost } from "@vault/vault-client";

/**
 * The http(s) URL to open for an item URL, or null. A URL without a scheme is read as https://
 * (`example.com:8080/login` is a host and port, not a scheme). Anything else (data:, file:,
 * javascript:, chrome: ...) is refused: items shared by a team are written by other people. So is one that reads like
 * another site than the one it opens (`hidesHost`), as with a user name or password in it
 * (`https://bank.example@evil.example`), or a backslash, which a browser reads as a slash
 * (`https://evil.example\@bank.example` opens evil.example).
 */
export function webUrl(raw: string): string | null {
  const s = raw.trim();
  if (hidesHost(s)) return null;
  const hostPort = /^[^/?#:]+:\d+(?:[/?#]|$)/.test(s);
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) && !hostPort;
  if (hasScheme && !/^https?:/i.test(s)) return null;
  try {
    const u = new URL(hasScheme ? s : `https://${s}`);
    if (u.username !== "" || u.password !== "") return null;
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "" ? u.href : null;
  } catch {
    return null;
  }
}
