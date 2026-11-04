import type { ReplayMemory } from "@mesh/node-core";
import { describe, expect, it } from "vitest";

/**
 * Behavioural contract every {@link ReplayMemory} adapter must satisfy.
 *
 * This port earned a shared suite the way CLAUDE.md describes — the two
 * implementations disagreed in production. SQLite admitted a replay at exactly
 * `expiresAtMs === now` (`WHERE expires_at_ms > ?`) where the in-memory store
 * refused it, so the same envelope was a replay on one node and fresh on
 * another. The boundary is the whole point of the port, so it is pinned here
 * rather than in one adapter's own tests.
 */
export interface ReplayContractOptions {
  /** Called after each case; drop the temp file or close the handle here. */
  cleanup?: () => void | Promise<void>;
}

export function describeReplayMemoryContract(
  name: string,
  factory: () => ReplayMemory | Promise<ReplayMemory>,
  options: ReplayContractOptions = {},
): void {
  const NOW = 1_000_000;

  async function withMemory(
    body: (memory: ReplayMemory) => Promise<void>,
  ): Promise<void> {
    const memory = await factory();
    try {
      await body(memory);
    } finally {
      await options.cleanup?.();
    }
  }

  describe(`ReplayMemory contract: ${name}`, () => {
    it("does not know an id it was never told about", async () => {
      await withMemory(async (memory) => {
        expect(await memory.has("node_a", "msg_unknown", NOW)).toBe(false);
      });
    });

    it("recognises a remembered id before it expires", async () => {
      await withMemory(async (memory) => {
        await memory.remember("node_a", "msg_1", NOW + 1_000, NOW);

        expect(await memory.has("node_a", "msg_1", NOW)).toBe(true);
      });
    });

    it("still recognises it at the exact expiry instant", async () => {
      // The boundary that diverged. An envelope is admissible while
      // `now <= expiresAtMs`, so replay memory must still refuse it at
      // `now === expiresAtMs` — otherwise there is one millisecond in which
      // the same envelope passes admission twice.
      await withMemory(async (memory) => {
        await memory.remember("node_a", "msg_edge", NOW + 1_000, NOW);

        expect(await memory.has("node_a", "msg_edge", NOW + 1_000)).toBe(true);
      });
    });

    it("forgets it one millisecond later", async () => {
      await withMemory(async (memory) => {
        await memory.remember("node_a", "msg_edge", NOW + 1_000, NOW);

        expect(await memory.has("node_a", "msg_edge", NOW + 1_001)).toBe(false);
      });
    });

    it("keeps sender and message id distinct", async () => {
      await withMemory(async (memory) => {
        await memory.remember("node_a", "msg_shared", NOW + 1_000, NOW);

        expect(await memory.has("node_b", "msg_shared", NOW)).toBe(false);
        expect(await memory.has("node_a", "msg_other", NOW)).toBe(false);
      });
    });

    it("reports a new id as claimed and a live one as not", async () => {
      // The check and the write are one step, so this result, not `has`, is
      // what decides which of two copies of an envelope runs.
      await withMemory(async (memory) => {
        expect(await memory.remember("node_a", "msg_1", NOW + 1_000, NOW)).toBe(true);
        expect(await memory.remember("node_a", "msg_1", NOW + 1_000, NOW)).toBe(false);
      });
    });

    it("claims an id again once its entry has expired", async () => {
      await withMemory(async (memory) => {
        await memory.remember("node_a", "msg_1", NOW + 1_000, NOW);

        expect(await memory.remember("node_a", "msg_1", NOW + 3_000, NOW + 2_000)).toBe(true);
      });
    });

    it("lets exactly one of many concurrent claims win", async () => {
      await withMemory(async (memory) => {
        const results = await Promise.all(
          Array.from({ length: 20 }, () => memory.remember("node_a", "msg_race", NOW + 1_000, NOW)),
        );

        expect(results.filter((claimed) => claimed === true)).toHaveLength(1);
      });
    });

    it("never shortens a live entry", async () => {
      // A shorter-lived record of the same id must not reopen the window early.
      await withMemory(async (memory) => {
        await memory.remember("node_a", "msg_1", NOW + 5_000, NOW);
        await memory.remember("node_a", "msg_1", NOW + 1_000, NOW);

        expect(await memory.has("node_a", "msg_1", NOW + 4_000)).toBe(true);
      });
    });

    it("lets a re-remember extend an existing id", async () => {
      await withMemory(async (memory) => {
        await memory.remember("node_a", "msg_1", NOW + 1_000, NOW);
        await memory.remember("node_a", "msg_1", NOW + 5_000, NOW);

        expect(await memory.has("node_a", "msg_1", NOW + 4_000)).toBe(true);
      });
    });
  });
}
