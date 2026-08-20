import { describe, expect, it } from "vitest";
import { createMemoryReplayMemory } from "../src/index.js";

describe("createMemoryReplayMemory", () => {
  it("forgets an expired message id instead of treating it as a permanent replay", async () => {
    const replay = createMemoryReplayMemory();
    await replay.remember("node_sender", "message_expired", Date.now() - 1);

    await expect(replay.has("node_sender", "message_expired")).resolves.toBe(false);
  });

  it("treats an entry as live at exactly its expiry instant", async () => {
    const replay = createMemoryReplayMemory();
    const T = 1_000_000;

    await replay.remember("node_sender", "message_boundary", T, T - 1);

    await expect(replay.has("node_sender", "message_boundary", T)).resolves.toBe(true);
    await expect(replay.has("node_sender", "message_boundary", T + 1)).resolves.toBe(false);
  });

  it("evicts the oldest live ids once its bounded replay window is full", async () => {
    const replay = createMemoryReplayMemory({ maxEntries: 2 });
    const expiresAtMs = Date.now() + 60_000;

    await replay.remember("node_sender", "message_1", expiresAtMs);
    await replay.remember("node_sender", "message_2", expiresAtMs);
    await replay.remember("node_sender", "message_3", expiresAtMs);

    await expect(replay.has("node_sender", "message_1")).resolves.toBe(false);
    await expect(replay.has("node_sender", "message_2")).resolves.toBe(true);
    await expect(replay.has("node_sender", "message_3")).resolves.toBe(true);
  });
});
