import { cpus } from "node:os";
import { defineConfig } from "vitest/config";

const maxWorkers = Math.max(2, Math.floor(cpus().length / 2));

const shared = {
  pool: "forks" as const,
  maxWorkers,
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
          exclude: ["tests/e2e/**", "tests/evals/**"],
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: "contract",
          ...shared,
          // Adapter interchangeability gate (AGENTS.md). Must fail loudly on an
          // empty selection, otherwise a renamed file silently empties it.
          passWithNoTests: false,
          testTimeout: 30_000,
          include: [
            "packages/testing/tests/executor-contract.test.ts",
            "packages/testing/tests/in-process-transport.test.ts",
            "packages/testing/tests/replay-contract.test.ts",
            "packages/sessions/tests/memory-session-store-contract.test.ts",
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
