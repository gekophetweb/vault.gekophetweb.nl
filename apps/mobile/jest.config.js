// Screen tests under jest-expo. They live outside app/, where Expo Router would take them for routes.
module.exports = {
  preset: "jest-expo",
  testMatch: ["<rootDir>/__tests__/**/*.test.tsx", "<rootDir>/src/ui/**/*.test.tsx"],
  // With a cold transform cache the first render of a screen spends many seconds transpiling React Native's
  // lazily required components, more than Jest's default 5 s.
  testTimeout: 30_000,
  // The workspace packages are ESM TypeScript importing "./x.js" for "./x.ts": map those to the source.
  moduleNameMapper: { "^(\\.{1,2}/.*)\\.js$": "$1" },
};
