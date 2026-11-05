import { MeshErrorCode, asSessionId } from "@mesh/domain";
import { mkdtempSync, rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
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
      store.put({
        sessionId,
        version: 1,
        policyDigest: "digest_1",
        recentMessages: [],
        updatedAtMs: 100,
      }, 0),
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
      store.put({
        sessionId,
        version: 1,
        policyDigest: "digest_x",
        recentMessages: [],
        updatedAtMs: 999,
      }, 0),
    ).resolves.toEqual({ ok: true, value: undefined });
  });

  it("put with correct expectedVersion succeeds and updates the record", async () => {
    const store = makeStore();
    const sessionId = asSessionId("session_update");

    await store.put({
      sessionId,
      version: 1,
      policyDigest: "digest_v1",
      recentMessages: [{ role: "user" as const, text: "first" }],
      updatedAtMs: 1000,
    }, 0);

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

  // Reopening the same path proves the handle was actually released — the
  // mesh store is the sole owner now, rather than one of two objects each
  // carrying its own closed flag.
  const reopened = createSqliteMeshStore(dbPath);
  try {
    await expect(reopened.sessionStore.get(asSessionId("session_reopen"))).resolves.toMatchObject(
      { version: 1 },
    );
  } finally {
    reopened.close();
  }
});

describe("mesh store metrics", () => {
  it("keeps metrics in the same file, across a reopen", async () => {
    const { emptyMeasures, MINUTE_MS } = await import("@mesh/metrics");
    const dir = mkdtempSync(path.join(os.tmpdir(), "mesh-store-metrics-"));
    const dbPath = path.join(dir, "mesh.db");
    try {
      const first = createSqliteMeshStore(dbPath);
      await first.metricsStore.addRollup({
        ...emptyMeasures(),
        count: 3,
        bucketMs: 0,
        widthMs: MINUTE_MS,
        dims: { model: "m", sender: "s", executor: "e", outcome: "ok", refusal: "", mode: "local", peer: "" },
      });
      expect(first.fileSizeBytes()).toBeGreaterThan(0);
      expect(await first.replayCount()).toBe(0);
      first.close();

      const second = createSqliteMeshStore(dbPath);
      expect((await second.metricsStore.rollups(0, MINUTE_MS))[0]?.count).toBe(3);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
