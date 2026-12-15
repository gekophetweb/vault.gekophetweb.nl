const SERVER_MESSAGE_MAX = 200;

/**
 * The server's own wording, as an app may show it: one line, at most SERVER_MESSAGE_MAX characters, links and
 * addresses taken out, so a server can't put a link to follow (or a long story) in the app's own UI.
 */
export function plainServerMessage(message: string): string {
  const plain = message
    // eslint-disable-next-line no-control-regex -- control characters are what this takes out
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi, "[link removed]")
    .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "[address removed]")
    .replace(/\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|app|dev|nl|info|xyz|link|site|online|ru|cn)\b\S*/gi, "[link removed]")
    .trim();
  return plain.length > SERVER_MESSAGE_MAX ? `${plain.slice(0, SERVER_MESSAGE_MAX - 1)}…` : plain;
}
