// Screen tests under jest-expo. They live outside app/, where Expo Router would take them for routes.
const preset = require("jest-expo/jest-preset");

// The item screens are compiled with the React Compiler, as Metro compiles the whole app (app.config.ts:
// experiments.reactCompiler): a read the compiler caches would pass here and be stale on the phone. Only these for
// now: other screens still have to be checked under the compiler before they join.
const JS = "\\.[jt]sx?$";
const [babelJest, babelOptions] = preset.transform[JS];
const compiled = [babelJest, { ...babelOptions, caller: { ...babelOptions.caller, supportsReactCompiler: true } }];

module.exports = {
  preset: "jest-expo",
  testMatch: ["<rootDir>/__tests__/**/*.test.tsx", "<rootDir>/src/ui/**/*.test.tsx"],
  // The first pattern that matches wins.
  transform: { "[\\\\/]app[\\\\/]item[\\\\/][^\\\\/]+\\.tsx$": compiled, ...preset.transform },
  // With a cold transform cache the first render of a screen spends many seconds transpiling React Native's
  // lazily required components, more than Jest's default 5 s.
  testTimeout: 30_000,
  // The workspace packages are ESM TypeScript importing "./x.js" for "./x.ts": map those to the source.
  moduleNameMapper: { "^(\\.{1,2}/.*)\\.js$": "$1" },
};
