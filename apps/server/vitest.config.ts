import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    fileParallelism: false,
    // Many tests run dozens of Argon2 hashes against a real database; 5 s is too tight on a busy machine.
    testTimeout: 30_000,
  },
});
