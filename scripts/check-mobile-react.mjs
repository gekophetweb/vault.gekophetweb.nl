// apps/mobile runs the React its Expo SDK fixes, which can differ from the React the web app and the
// extension use (latest, in the repo's node_modules). This check fails unless apps/mobile, and React Native
// itself, resolve React to the version apps/mobile asks for. Run it after installing apps/mobile.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "mobile");
const wanted = JSON.parse(readFileSync(join(mobileDir, "package.json"), "utf8")).dependencies.react;

const fromMobile = createRequire(join(mobileDir, "package.json"));
const rnDir = dirname(fromMobile.resolve("react-native/package.json"));
const fromReactNative = createRequire(join(rnDir, "package.json"));

const found = [
  ["apps/mobile", fromMobile.resolve("react/package.json")],
  [`react-native (${rnDir})`, fromReactNative.resolve("react/package.json")],
].map(([from, path]) => ({ from, path, version: JSON.parse(readFileSync(path, "utf8")).version }));

const wrong = found.filter((f) => f.version !== wanted);
if (wrong.length > 0) {
  for (const f of wrong) console.error(`react ${f.version} from ${f.from} (${f.path}), wanted ${wanted}`);
  process.exit(1);
}
console.log(`ok react ${wanted}`);
