import type { ReplayMemory } from "@mesh/node-core";
import { describe, expect, it } from "vitest";

const SHORT_TTL_MS = 1_000;
const JUST_AFTER_SHORT_TTL_MS = SHORT_TTL_MS + 1;
const MIDDLE_TTL_MS = 2_000;
const RENEWED_TTL_MS = 3_000;
const BEFORE_LONG_TTL_MS = 4_000;
const LONG_TTL_MS = 5_000;
const RACING_CALLERS = 20;
const NOW = 1_000_000;
const SENDER = "node_a";
const FIRST_MESSAGE = "msg_1";
const EDGE_MESSAGE = "msg_edge";

export interface ReplayContractOptions {
  /** Called after each case; drop the temp file or close the handle here. */
  cleanup?: () => void | Promise<void>;
}

type WithMemory = (body: (memory: ReplayMemory) => Promise<void>) => Promise<void>;

function createMemoryRunner(
  factory: () => ReplayMemory | Promise<ReplayMemory>,
  options: ReplayContractOptions,
): WithMemory {
  return async (body) => {
    const memory = await factory();
    try {
      await body(memory);
    } finally {
      await options.cleanup?.();
    }
  };
}

function describeExpiry(withMemory: WithMemory): void {
  it("does not know an id it was never told about", async () => {
    await withMemory(async (memory) => {
      expect(await memory.has(SENDER, "msg_unknown", NOW)).toBe(false);
    });
  });

  it("recognises a remembered id before it expires", async () => {
    await withMemory(async (memory) => {
      await memory.remember(SENDER, FIRST_MESSAGE, NOW + SHORT_TTL_MS, NOW);

      expect(await memory.has(SENDER, FIRST_MESSAGE, NOW)).toBe(true);
    });
  });

  it("still recognises it at the exact expiry instant", async () => {
    await withMemory(async (memory) => {
      await memory.remember(SENDER, EDGE_MESSAGE, NOW + SHORT_TTL_MS, NOW);

      expect(await memory.has(SENDER, EDGE_MESSAGE, NOW + SHORT_TTL_MS)).toBe(true);
    });
  });

  it("forgets it one millisecond later", async () => {
    await withMemory(async (memory) => {
      await memory.remember(SENDER, EDGE_MESSAGE, NOW + SHORT_TTL_MS, NOW);

      expect(await memory.has(SENDER, EDGE_MESSAGE, NOW + JUST_AFTER_SHORT_TTL_MS)).toBe(false);
    });
  });

  it("keeps sender and message id distinct", async () => {
    await withMemory(async (memory) => {
      await memory.remember(SENDER, "msg_shared", NOW + SHORT_TTL_MS, NOW);

      expect(await memory.has("node_b", "msg_shared", NOW)).toBe(false);
      expect(await memory.has(SENDER, "msg_other", NOW)).toBe(false);
    });
  });
}

function describeClaims(withMemory: WithMemory): void {
  it("reports a new id as claimed and a live one as not", async () => {
    await withMemory(async (memory) => {
      expect(await memory.remember(SENDER, FIRST_MESSAGE, NOW + SHORT_TTL_MS, NOW)).toBe(true);
      expect(await memory.remember(SENDER, FIRST_MESSAGE, NOW + SHORT_TTL_MS, NOW)).toBe(false);
    });
  });

  it("claims an id again once its entry has expired", async () => {
    await withMemory(async (memory) => {
      await memory.remember(SENDER, FIRST_MESSAGE, NOW + SHORT_TTL_MS, NOW);

      expect(
        await memory.remember(SENDER, FIRST_MESSAGE, NOW + RENEWED_TTL_MS, NOW + MIDDLE_TTL_MS),
      ).toBe(true);
    });
  });

  it("lets exactly one of many concurrent claims win", async () => {
    await withMemory(async (memory) => {
      const results = await Promise.all(
        Array.from({ length: RACING_CALLERS }, () =>
          memory.remember(SENDER, "msg_race", NOW + SHORT_TTL_MS, NOW),
        ),
      );

      expect(results.filter((claimed) => claimed === true)).toHaveLength(1);
    });
  });

  it("never shortens a live entry", async () => {
    await withMemory(async (memory) => {
      await memory.remember(SENDER, FIRST_MESSAGE, NOW + LONG_TTL_MS, NOW);
      await memory.remember(SENDER, FIRST_MESSAGE, NOW + SHORT_TTL_MS, NOW);

      expect(await memory.has(SENDER, FIRST_MESSAGE, NOW + BEFORE_LONG_TTL_MS)).toBe(true);
    });
  });

  it("lets a re-remember extend an existing id", async () => {
    await withMemory(async (memory) => {
      await memory.remember(SENDER, FIRST_MESSAGE, NOW + SHORT_TTL_MS, NOW);
      await memory.remember(SENDER, FIRST_MESSAGE, NOW + LONG_TTL_MS, NOW);

      expect(await memory.has(SENDER, FIRST_MESSAGE, NOW + BEFORE_LONG_TTL_MS)).toBe(true);
    });
  });
}

/**
 * Behavioural contract every {@link ReplayMemory} adapter must satisfy.
 *
 * The expiry boundary is pinned here rather than in one adapter's tests: an
 * entry must be judged the same way at `expiresAtMs === now` by every
 * implementation, or an envelope is a replay on one node and fresh on another.
 */
export function describeReplayMemoryContract(
  name: string,
  factory: () => ReplayMemory | Promise<ReplayMemory>,
  options: ReplayContractOptions = {},
): void {
  const withMemory = createMemoryRunner(factory, options);

  describe(`ReplayMemory contract: ${name}`, () => {
    describeExpiry(withMemory);
    describeClaims(withMemory);
  });
}
