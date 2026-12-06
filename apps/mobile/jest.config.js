// Screen tests under jest-expo. They live outside app/, where Expo Router would take them for routes.
module.exports = {
  preset: "jest-expo",
  testMatch: ["<rootDir>/__tests__/**/*.test.tsx", "<rootDir>/src/ui/**/*.test.tsx"],
};
