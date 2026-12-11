import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["tests/helpers/setup.ts"],
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    // Scenario tests drive a real App over JSON-RPC step by step. They take
    // 1-3 s on Linux CI and up to 3x that on the macOS and Windows runners,
    // so the 5 s default would fail them for speed, not behavior.
    testTimeout: 30_000,
  },
});
