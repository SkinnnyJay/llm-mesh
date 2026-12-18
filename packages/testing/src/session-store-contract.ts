import { asSessionId, MeshErrorCode } from "@mesh/domain";
import type { SessionRecord, SessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import { defined } from "./defined.js";

const DIGEST_HEX_CHARS = 64;
const BASE_UPDATED_AT_MS = 1_000;
const STALE_VERSION = 7;
const FIRST_TEXT = "turn";
const REPLY_ROLE = "assistant" as const;

export interface SessionStoreContractOptions {
  /** Called after each case; drop the temp file or close the handle here. */
  cleanup?: () => void | Promise<void>;
}

type WithStore = (body: (store: SessionStore) => Promise<void>) => Promise<void>;

const SESSION = asSessionId("session_contract");

function recordAt(version: number, text = FIRST_TEXT): SessionRecord {
  return {
    sessionId: SESSION,
    version,
    policyDigest: "d".repeat(DIGEST_HEX_CHARS),
    recentMessages: [{ role: REPLY_ROLE, text }],
    updatedAtMs: BASE_UPDATED_AT_MS + version,
  };
}

function createStoreRunner(
  factory: () => SessionStore | Promise<SessionStore>,
  options: SessionStoreContractOptions,
): WithStore {
  return async (body) => {
    const store = await factory();
    try {
      await body(store);
    } finally {
      await options.cleanup?.();
    }
  };
}

function describeFirstWrite(withStore: WithStore): void {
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
      const result = await store.put(recordAt(1), STALE_VERSION);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(MeshErrorCode.Conflict);
      await expect(store.get(SESSION)).resolves.toBeNull();
    });
  });
}

function describeOwner(withStore: WithStore): void {
  it("keeps the owner on a record, and leaves it absent when none was set", async () => {
    await withStore(async (store) => {
      await store.put({ ...recordAt(1), ownerNodeId: "node_owner" }, 0);
      await expect(store.get(SESSION)).resolves.toMatchObject({ ownerNodeId: "node_owner" });

      await store.put(recordAt(2), 1);
      const unowned = await store.get(SESSION);
      expect(unowned?.ownerNodeId).toBeUndefined();
    });
  });
}

function describeCompareAndSet(withStore: WithStore): void {
  it("advances a session when the expected version matches", async () => {
    await withStore(async (store) => {
      await store.put(recordAt(1), 0);

      await expect(store.put(recordAt(2, "second"), 1)).resolves.toMatchObject({
        ok: true,
      });
      await expect(store.get(SESSION)).resolves.toMatchObject({
        version: 2,
        recentMessages: [{ role: REPLY_ROLE, text: "second" }],
      });
    });
  });

  it("refuses a stale write and leaves the newer record intact", async () => {
    await withStore(async (store) => {
      await store.put(recordAt(1), 0);
      await store.put(recordAt(2, "winner"), 1);

      const stale = await store.put(recordAt(2, "loser"), 1);

      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.error.code).toBe(MeshErrorCode.Conflict);
      await expect(store.get(SESSION)).resolves.toMatchObject({
        recentMessages: [{ role: REPLY_ROLE, text: "winner" }],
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
}

function describeIsolation(withStore: WithStore): void {
  it("does not hand out a reference a caller can mutate", async () => {
    await withStore(async (store) => {
      await store.put(recordAt(1), 0);

      const first = defined(await store.get(SESSION));
      const messages = first.recentMessages as unknown as { text: string }[];
      defined(messages[0]).text = "tampered";

      await expect(store.get(SESSION)).resolves.toMatchObject({
        recentMessages: [{ role: REPLY_ROLE, text: FIRST_TEXT }],
      });
    });
  });

  it("keeps sessions separate", async () => {
    await withStore(async (store) => {
      const other = asSessionId("session_other");
      await store.put(recordAt(1), 0);
      await store.put({ ...recordAt(1, "elsewhere"), sessionId: other }, 0);

      await expect(store.get(SESSION)).resolves.toMatchObject({
        recentMessages: [{ role: REPLY_ROLE, text: FIRST_TEXT }],
      });
      await expect(store.get(other)).resolves.toMatchObject({
        recentMessages: [{ role: REPLY_ROLE, text: "elsewhere" }],
      });
    });
  });
}

/**
 * Behavioural contract every {@link SessionStore} adapter must satisfy.
 *
 * `put` is a compare-and-set, and durability rests on it: a node failing over
 * reads a peer's checkpoint, writes a turn, and depends on a stale write losing
 * rather than overwriting a newer one.
 */
export function describeSessionStoreContract(
  name: string,
  factory: () => SessionStore | Promise<SessionStore>,
  options: SessionStoreContractOptions = {},
): void {
  const withStore = createStoreRunner(factory, options);

  describe(`SessionStore contract: ${name}`, () => {
    describeFirstWrite(withStore);
    describeOwner(withStore);
    describeCompareAndSet(withStore);
    describeIsolation(withStore);
  });
}
