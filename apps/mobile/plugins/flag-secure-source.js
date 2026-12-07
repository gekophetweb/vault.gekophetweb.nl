// The line that makes every window of the app secure: no screenshots, no screen recording, a blank recents
// preview (spec §8.9). Set in onCreate, before the content exists, so not even the first frame is capturable.
const LINE = "window.setFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE, android.view.WindowManager.LayoutParams.FLAG_SECURE)";
const MARKER = "// @generated vault-flag-secure";

/** MainActivity.kt with FLAG_SECURE set at the start of onCreate (unchanged when it already is). */
function addFlagSecure(source) {
  if (source.includes("FLAG_SECURE")) return source;
  const call = /^([ \t]*)super\.onCreate\([^)]*\)/m;
  if (!call.test(source)) throw new Error("with-flag-secure: no super.onCreate(...) call found in MainActivity");
  return source.replace(call, (match, indent) => `${indent}${MARKER}\n${indent}${LINE}\n${match}`);
}

module.exports = { addFlagSecure };
