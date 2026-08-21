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
          // Not a pure unit project: it also holds the repo-scanning gates and
          // the CLI tests that spawn real nodes, whose own budgets are already
          // larger than vitest's 5s default. Leaving that default in place made
          // the enclosing test die before its helper's timeout could report
          // anything useful, which surfaced as a flake in whichever heavy test
          // lost the scheduling race. Matches the e2e and evals projects below.
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: "contract",
          ...shared,
          // Adapter interchangeability gate (CLAUDE.md). Must fail loudly on an
          // empty selection, otherwise a renamed file silently empties it.
          passWithNoTests: false,
          include: [
            "packages/testing/tests/executor-contract.test.ts",
            "packages/testing/tests/in-process-transport.test.ts",
            "packages/testing/tests/replay-contract.test.ts",
            "adapters/*/tests/*contract*.test.ts",
            "adapters/executor-*/tests/*-executor.test.ts",
            "adapters/transport-libp2p/tests/libp2p-transport.test.ts",
          ],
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
