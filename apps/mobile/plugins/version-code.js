/**
 * Android's version code for a version: 0.1.36 is 1036, 1.2.3 is 1002003. It goes up with every release, so Android
 * refuses to put an older build over a newer one. Minor and patch stop at 999, and Android at 2100000000.
 */
function versionCode(version) {
  const m = /^(\d+)\.(\d{1,3})\.(\d{1,3})$/.exec(version);
  const code = m ? Number(m[1]) * 1_000_000 + Number(m[2]) * 1_000 + Number(m[3]) : 0;
  if (code < 1 || code > 2_100_000_000) throw new Error(`No Android version code for version ${version}`);
  return code;
}

module.exports = { versionCode };
