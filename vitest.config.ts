import { defineConfig } from "vitest/config";

const shared = {
  pool: "forks" as const,
  passWithNoTests: true,
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "default",
          ...shared,
          include: [
            "packages/*/tests/**/*.test.ts",
            "packages/*/src/**/*.test.ts",
            "adapters/*/tests/**/*.test.ts",
            "apps/*/tests/**/*.test.ts",
            "devtools/*/tests/**/*.test.ts",
            "tests/**/*.test.ts",
          ],
          // e2e stays in default (npm test / test:e2e). Unit must not pull it in.
          exclude: ["tests/e2e/**", "tests/evals/**"],
        },
      },
      {
        test: {
          name: "e2e",
          ...shared,
          include: ["tests/e2e/**/*.test.ts"],
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: "evals",
          ...shared,
          include: ["tests/evals/**/*.test.ts"],
          testTimeout: 30_000,
        },
      },
    ],
  },
});
