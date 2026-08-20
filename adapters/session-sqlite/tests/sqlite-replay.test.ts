import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteMeshStore } from "../src/index.js";

function tempDbPath(): string {
  return path.join(os.tmpdir(), `mesh-replay-test-${randomBytes(8).toString("hex")}.db`);
}

describe("SqliteReplayMemory", () => {
  const stores: ReturnType<typeof createSqliteMeshStore>[] = [];

  afterEach(() => {
    for (const store of stores) {
      store.close();
    }
    stores.length = 0;
  });

  function makeStore(dbPath?: string) {
    const store = createSqliteMeshStore(dbPath ?? tempDbPath());
    stores.push(store);
    return store;
  }

  // The boundary must match packages/node-core/src/replay-memory.ts and the
  // expiry rule in admission.ts: an entry is live while now <= expiresAtMs.
  it("treats an entry as live at exactly its expiry instant", async () => {
    const { replayMemory } = makeStore();
    const T = 1_000_000;

    await replayMemory.remember("sender_b", "msg_boundary", T, T - 1);

    await expect(replayMemory.has("sender_b", "msg_boundary", T)).resolves.toBe(true);
    await expect(replayMemory.has("sender_b", "msg_boundary", T + 1)).resolves.toBe(false);
  });

  it("remember then has returns true", async () => {
    const { replayMemory } = makeStore();
    const expiresAtMs = Date.now() + 60_000;

    await replayMemory.remember("sender_a", "msg_1", expiresAtMs);

    await expect(replayMemory.has("sender_a", "msg_1")).resolves.toBe(true);
  });

  it("has returns false for unknown sender/message", async () => {
    const { replayMemory } = makeStore();

    await expect(replayMemory.has("sender_x", "msg_unknown")).resolves.toBe(false);
  });

  it("closes the combined store idempotently", () => {
    const store = makeStore();

    expect(() => {
      store.close();
      store.close();
    }).not.toThrow();
  });

  it("survives restart: close DB and reopen same path → has still true", async () => {
    const dbPath = tempDbPath();
    const expiresAtMs = Date.now() + 60_000;

    const first = createSqliteMeshStore(dbPath);
    await first.replayMemory.remember("sender_b", "msg_2", expiresAtMs);
    first.close();

    const second = createSqliteMeshStore(dbPath);
    stores.push(second);
    await expect(second.replayMemory.has("sender_b", "msg_2")).resolves.toBe(true);
  });

  it("expired entry: has returns false after expiry", async () => {
    const { replayMemory } = makeStore();
    const pastMs = Date.now() - 1;

    await replayMemory.remember("sender_c", "msg_expired", pastMs);

    await expect(replayMemory.has("sender_c", "msg_expired")).resolves.toBe(false);
  });
});
