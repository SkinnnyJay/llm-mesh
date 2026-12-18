import { describe, expect, it } from "vitest";
import { createMemoryReplayMemory, ReplayMemoryFullError } from "../src/index.js";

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

  it("refuses a new id instead of evicting a live one when full", async () => {
    const replay = createMemoryReplayMemory({ maxEntries: 2 });
    const expiresAtMs = Date.now() + 60_000;

    await replay.remember("node_sender", "message_1", expiresAtMs);
    await replay.remember("node_sender", "message_2", expiresAtMs);

    await expect(replay.remember("node_sender", "message_3", expiresAtMs)).rejects.toBeInstanceOf(
      ReplayMemoryFullError,
    );
    await expect(replay.has("node_sender", "message_1")).resolves.toBe(true);
    await expect(replay.has("node_sender", "message_3")).resolves.toBe(false);
  });

  it("makes room from expired ids and still extends a live one when full", async () => {
    const replay = createMemoryReplayMemory({ maxEntries: 2 });
    const T = 1_000_000;

    await replay.remember("node_sender", "message_old", T + 10, T);
    await replay.remember("node_sender", "message_live", T + 60_000, T);

    await expect(replay.remember("node_sender", "message_live", T + 90_000, T + 20)).resolves.toBe(
      false,
    );
    await expect(replay.remember("node_sender", "message_new", T + 60_000, T + 20)).resolves.toBe(
      true,
    );
  });
});
