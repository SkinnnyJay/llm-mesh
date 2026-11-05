import { cpus } from "node:os";
import { defineConfig } from "vitest/config";

/**
 * Six test files spawn real `mesh-node` / `mesh-client` processes. One binds in
 * ~260ms on a warm, idle machine, but vitest sizes its pool from the core count
 * and knows nothing about those children — so one fork per core, each starting
 * one to three servers, oversubscribes the machine several times over. Under
 * that contention startup misses budgets that are generous when idle, and a
 * suite that fails differently on every run cannot tell anyone whether their
 * change broke something.
 *
 * Halving the fork count leaves room for the processes the tests themselves
 * start. The point is not that 20s is too short — it is that a timeout only
 * measures something when the machine is not thrashing.
 */
const maxWorkers = Math.max(2, Math.floor(cpus().length / 2));

const shared = {
  pool: "forks" as const,
  // `maxWorkers`, not `poolOptions.forks.maxForks`: Vitest 4 removed the
  // latter and ignored it silently apart from a deprecation line, so the cap
  // this comment describes was not in force at all until it was named
  // correctly.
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
            // The admin console's SSR snapshot tests render JSX.
            "apps/*/tests/**/*.test.tsx",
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
          // Adapter interchangeability gate (AGENTS.md). Must fail loudly on an
          // empty selection, otherwise a renamed file silently empties it.
          passWithNoTests: false,
          // Same 30s budget as every sibling project. This one was missed, so
          // adapters that stand up real HTTP and libp2p servers were judged
          // against vitest's 5s default — a budget that measures machine load,
          // not interchangeability.
          testTimeout: 30_000,
          include: [
            "packages/testing/tests/executor-contract.test.ts",
            "packages/testing/tests/in-process-transport.test.ts",
            "packages/testing/tests/replay-contract.test.ts",
            "packages/sessions/tests/memory-session-store-contract.test.ts",
            "packages/metrics/tests/memory-store-contract.test.ts",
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
