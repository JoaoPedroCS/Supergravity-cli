import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    maxWorkers: 4,
    maxConcurrency: 4,
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/mascot/model-art.generated.ts"],
      thresholds: {
        lines: 95,
        branches: 88,
        functions: 94.76,
        statements: 94,
        "src/*.ts": { lines: 93, branches: 85, functions: 85, statements: 92 },
        "src/engine/**/*.ts": { lines: 93, branches: 85, functions: 91, statements: 91 },
        "src/acp/**/*.ts": { lines: 94, branches: 85, functions: 92, statements: 92 },
        "src/store/**/*.ts": { lines: 95, branches: 90, functions: 97, statements: 94 },
        "src/git/**/*.ts": { lines: 96, branches: 85, functions: 95, statements: 93 },
        "src/input/**/*.ts": { lines: 93, branches: 90, functions: 91, statements: 92 },
        "src/domain/**/*.ts": { lines: 98, branches: 90, functions: 98, statements: 98 },
        "src/util/**/*.ts": { lines: 97, branches: 95, functions: 98, statements: 97 },
        "src/ui/**/*.ts": { lines: 93, branches: 86, functions: 93, statements: 92 },
        "src/types/**/*.ts": { lines: 90, branches: 85, functions: 90, statements: 90 },
      },
      reporter: ["text-summary", "json-summary"],
    },
    setupFiles: ["tests/helpers/setup.ts"],
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    // Scenario tests drive a real App over JSON-RPC step by step. They take
    // 1-3 s on Linux CI and up to 3x that on the macOS and Windows runners,
    // so the 5 s default would fail them for speed, not behavior.
    testTimeout: 30_000,
  },
});
