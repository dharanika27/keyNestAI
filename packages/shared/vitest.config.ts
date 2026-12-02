import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Real Argon2id key derivation is intentionally slow and runs in many files in parallel;
    // the 5s default intermittently expired under load. Only the allowed time is widened.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
