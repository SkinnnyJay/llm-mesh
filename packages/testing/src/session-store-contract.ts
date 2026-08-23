import { asSessionId, MeshErrorCode } from "@mesh/domain";
import type { SessionRecord, SessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";

/**
 * Behavioural contract every {@link SessionStore} adapter must satisfy.
 *
 * `put` is a compare-and-set, and it is the whole durability story: a node
 * failing over reads a peer's checkpoint, writes a turn, and depends on a
 * stale write losing rather than silently overwriting a newer one. Two
 * implementations exist, the port has no shared suite, and the sibling
 * `ReplayMemory` contract exists because those two disagreed in production
 * on exactly this kind of boundary condition.
 */
export interface SessionStoreContractOptions {
  /** Called after each case; drop the temp file or close the handle here. */
  cleanup?: () => void | Promise<void>;
}

export function describeSessionStoreContract(
  name: string,
  factory: () => SessionStore | Promise<SessionStore>,
  options: SessionStoreContractOptions = {},
): void {
  const SESSION = asSessionId("session_contract");

  function recordAt(version: number, text = "turn"): SessionRecord {
    return {
      sessionId: SESSION,
      version,
      policyDigest: "d".repeat(64),
      recentMessages: [{ role: "assistant", text }],
      updatedAtMs: 1_000 + version,
    };
  }

  // Same shape as the ReplayMemory contract: the factory runs per case and
  // cleanup is guaranteed, without every adapter repeating hook wiring.
  async function withStore(
    body: (store: SessionStore) => Promise<void>,
  ): Promise<void> {
    const store = await factory();
    try {
      await body(store);
    } finally {
      await options.cleanup?.();
    }
  }

  describe(`SessionStore contract: ${name}`, () => {
    it("returns null for a session it has never seen", async () => {
      await withStore(async (store) => {
        await expect(store.get(SESSION)).resolves.toBeNull();
      });
    });

    it("writes a first record only when told the session does not exist", async () => {
      await withStore(async (store) => {
        await expect(store.put(recordAt(1), 0)).resolves.toMatchObject({ ok: true });
        await expect(store.get(SESSION)).resolves.toMatchObject({ version: 1 });
      });
    });

    it("refuses a first write that claims a version already exists", async () => {
      await withStore(async (store) => {
        const result = await store.put(recordAt(1), 7);

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.Conflict);
        await expect(store.get(SESSION)).resolves.toBeNull();
      });
    });

    it("advances a session when the expected version matches", async () => {
      await withStore(async (store) => {
        await store.put(recordAt(1), 0);

        await expect(store.put(recordAt(2, "second"), 1)).resolves.toMatchObject({
          ok: true,
        });
        await expect(store.get(SESSION)).resolves.toMatchObject({
          version: 2,
          recentMessages: [{ role: "assistant", text: "second" }],
        });
      });
    });

    it("refuses a stale write and leaves the newer record intact", async () => {
      await withStore(async (store) => {
        // The failover case: two nodes both read version 1 and both try to write
        // 2. Losing has to mean losing, or an acknowledged turn disappears.
        await store.put(recordAt(1), 0);
        await store.put(recordAt(2, "winner"), 1);

        const stale = await store.put(recordAt(2, "loser"), 1);

        expect(stale.ok).toBe(false);
        if (!stale.ok) expect(stale.error.code).toBe(MeshErrorCode.Conflict);
        await expect(store.get(SESSION)).resolves.toMatchObject({
          recentMessages: [{ role: "assistant", text: "winner" }],
        });
      });
    });

    it("keeps concurrent writers from both winning", async () => {
      await withStore(async (store) => {
        await store.put(recordAt(1), 0);

        const results = await Promise.all([
          store.put(recordAt(2, "a"), 1),
          store.put(recordAt(2, "b"), 1),
        ]);

        expect(results.filter((result) => result.ok)).toHaveLength(1);
        await expect(store.get(SESSION)).resolves.toMatchObject({ version: 2 });
      });
    });

    it("does not hand out a reference a caller can mutate", async () => {
      await withStore(async (store) => {
        // A store that returns its own record lets a caller edit the session by
        // accident, and the two implementations must not differ on that.
        await store.put(recordAt(1), 0);

        const first = (await store.get(SESSION))!;
        const messages = first.recentMessages as unknown as { text: string }[];
        messages[0]!.text = "tampered";

        await expect(store.get(SESSION)).resolves.toMatchObject({
          recentMessages: [{ role: "assistant", text: "turn" }],
        });
      });
    });

    it("keeps sessions separate", async () => {
      await withStore(async (store) => {
        const other = asSessionId("session_other");
        await store.put(recordAt(1), 0);
        await store.put({ ...recordAt(1, "elsewhere"), sessionId: other }, 0);

        await expect(store.get(SESSION)).resolves.toMatchObject({
          recentMessages: [{ role: "assistant", text: "turn" }],
        });
        await expect(store.get(other)).resolves.toMatchObject({
          recentMessages: [{ role: "assistant", text: "elsewhere" }],
        });
      });
    });
  });
}
