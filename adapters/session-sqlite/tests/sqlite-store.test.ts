import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asSessionId, defined, MeshErrorCode } from "@mesh/domain";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteMeshStore, createSqliteSessionStore } from "../src/index.js";

function tempDbPath(): string {
  return path.join(os.tmpdir(), `mesh-test-${randomBytes(8).toString("hex")}.db`);
}

describe("createSqliteSessionStore", () => {
  const stores: ReturnType<typeof createSqliteSessionStore>[] = [];

  afterEach(() => {
    for (const store of stores) {
      store.close();
    }
    stores.length = 0;
  });

  function makeStore() {
    const store = createSqliteSessionStore(tempDbPath());
    stores.push(store);
    return store;
  }

  it.skipIf(process.platform === "win32")(
    "creates the transcript database with owner-only permissions",
    async () => {
      const dbPath = tempDbPath();
      const store = createSqliteSessionStore(dbPath);
      stores.push(store);

      expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
    },
  );

  it("round-trips a stored session record", async () => {
    const store = makeStore();
    const record = {
      sessionId: asSessionId("session_1"),
      version: 1,
      policyDigest: "digest_abc",
      recentMessages: [
        { role: "user" as const, text: "hello" },
        { role: "assistant" as const, text: "world" },
      ],
      updatedAtMs: 1234567890,
    };

    await expect(store.put(record, 0)).resolves.toEqual({ ok: true, value: undefined });
    await expect(store.get(record.sessionId)).resolves.toEqual(record);
  });

  it("returns null for an unknown session", async () => {
    const store = makeStore();
    await expect(store.get(asSessionId("no_such_session"))).resolves.toBeNull();
  });

  it("closes idempotently when cleanup runs more than once", () => {
    const store = makeStore();

    expect(() => {
      store.close();
      store.close();
    }).not.toThrow();
  });

  it("returns a conflict error when expectedVersion mismatches", async () => {
    const store = makeStore();
    const sessionId = asSessionId("session_cas");

    await expect(
      store.put(
        {
          sessionId,
          version: 1,
          policyDigest: "digest_1",
          recentMessages: [],
          updatedAtMs: 100,
        },
        0,
      ),
    ).resolves.toEqual({ ok: true, value: undefined });

    await expect(
      store.put(
        {
          sessionId,
          version: 2,
          policyDigest: "digest_2",
          recentMessages: [],
          updatedAtMs: 200,
        },
        0,
      ),
    ).resolves.toEqual({
      ok: false,
      error: { code: MeshErrorCode.Conflict, message: "version conflict" },
    });
  });

  it("put with expectedVersion 0 succeeds when no prior record exists", async () => {
    const store = makeStore();
    const sessionId = asSessionId("session_new");

    await expect(
      store.put(
        {
          sessionId,
          version: 1,
          policyDigest: "digest_x",
          recentMessages: [],
          updatedAtMs: 999,
        },
        0,
      ),
    ).resolves.toEqual({ ok: true, value: undefined });
  });

  it("put with correct expectedVersion succeeds and updates the record", async () => {
    const store = makeStore();
    const sessionId = asSessionId("session_update");

    await store.put(
      {
        sessionId,
        version: 1,
        policyDigest: "digest_v1",
        recentMessages: [{ role: "user" as const, text: "first" }],
        updatedAtMs: 1000,
      },
      0,
    );

    const updated = {
      sessionId,
      version: 2,
      policyDigest: "digest_v2",
      recentMessages: [
        { role: "user" as const, text: "first" },
        { role: "assistant" as const, text: "second" },
      ],
      updatedAtMs: 2000,
    };

    await expect(store.put(updated, 1)).resolves.toEqual({ ok: true, value: undefined });
    await expect(store.get(sessionId)).resolves.toEqual(updated);
  });
});

it("releases the file when the mesh store is closed", async () => {
  const dbPath = tempDbPath();
  const store = createSqliteMeshStore(dbPath);
  await store.sessionStore.put(
    {
      sessionId: asSessionId("session_reopen"),
      version: 1,
      policyDigest: "digest",
      recentMessages: [],
      updatedAtMs: 1,
    },
    0,
  );

  store.close();

  const reopened = createSqliteMeshStore(dbPath);
  try {
    await expect(reopened.sessionStore.get(asSessionId("session_reopen"))).resolves.toMatchObject({
      version: 1,
    });
  } finally {
    reopened.close();
  }
});

it("adds the owner column to a database written before owners existed", async () => {
  const dbPath = tempDbPath();
  const legacy = new BetterSqlite3(dbPath);
  legacy.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      policy_digest TEXT NOT NULL,
      recent_messages TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    INSERT INTO sessions VALUES ('session_old', 3, 'digest', '[]', 7);
  `);
  legacy.close();

  const store = createSqliteSessionStore(dbPath);
  try {
    const old = await store.get(asSessionId("session_old"));
    expect(old).toMatchObject({ version: 3 });
    expect(old?.ownerNodeId).toBeUndefined();

    await store.put({ ...defined(old), version: 4, ownerNodeId: "node_owner" }, 3);
    await expect(store.get(asSessionId("session_old"))).resolves.toMatchObject({
      ownerNodeId: "node_owner",
    });
  } finally {
    store.close();
  }
});

describe("sqlite session bound", () => {
  it("drops the least recently updated sessions past the cap", async () => {
    const store = createSqliteMeshStore(tempDbPath(), { maxSessions: 3 });
    try {
      for (let i = 1; i <= 5; i += 1) {
        const saved = await store.sessionStore.put(
          {
            sessionId: asSessionId(`session_${i}`),
            version: 1,
            policyDigest: "digest",
            recentMessages: [],
            updatedAtMs: i,
          },
          0,
        );
        expect(saved.ok).toBe(true);
      }

      expect(await store.sessionCount()).toBe(3);
      expect(await store.sessionStore.get(asSessionId("session_1"))).toBeNull();
      expect(await store.sessionStore.get(asSessionId("session_2"))).toBeNull();
      expect(await store.sessionStore.get(asSessionId("session_5"))).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("keeps updating a session that is already stored", async () => {
    const store = createSqliteMeshStore(tempDbPath(), { maxSessions: 1 });
    try {
      const id = asSessionId("session_a");
      const record = { sessionId: id, policyDigest: "d", recentMessages: [], updatedAtMs: 1 };
      await store.sessionStore.put({ ...record, version: 1 }, 0);
      const second = await store.sessionStore.put({ ...record, version: 2, updatedAtMs: 2 }, 1);

      expect(second.ok).toBe(true);
      expect((await store.sessionStore.get(id))?.version).toBe(2);
    } finally {
      store.close();
    }
  });
});
