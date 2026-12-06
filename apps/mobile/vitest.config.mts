import { defineConfig } from "vitest/config";

// Plain TypeScript under src/ (session, storage, helpers). Screens are tested with Jest (jest.config.js).
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
