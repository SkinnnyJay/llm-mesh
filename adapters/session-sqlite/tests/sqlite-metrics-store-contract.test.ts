import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeMetricsStoreContract } from "@mesh/testing/metrics-store-contract";
import { emptyMeasures, MINUTE_MS } from "@mesh/metrics";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteMetricsStore, type SqliteMetricsStore } from "../src/index.js";

const open: Array<{ store: SqliteMetricsStore; dir: string }> = [];

afterEach(() => {
  while (open.length > 0) {
    const { store, dir } = open.pop()!;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describeMetricsStoreContract("createSqliteMetricsStore", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mesh-metrics-"));
  const store = createSqliteMetricsStore(path.join(dir, "mesh.db"));
  open.push({ store, dir });
  return store;
});

describe("a metrics table written by 1.7.0", () => {
  it("gains the peer dimension and keeps its rows", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mesh-metrics-v1-"));
    const file = path.join(dir, "sessions.sqlite");
    try {
      const old = new BetterSqlite3(file);
      old.exec(`
        CREATE TABLE metrics_rollups (
          bucket_ms INTEGER NOT NULL, width_ms INTEGER NOT NULL, model TEXT NOT NULL,
          sender TEXT NOT NULL, executor TEXT NOT NULL, outcome TEXT NOT NULL,
          refusal TEXT NOT NULL, mode TEXT NOT NULL, measures TEXT NOT NULL,
          PRIMARY KEY (bucket_ms, model, sender, executor, outcome, refusal, mode)
        );
      `);
      old
        .prepare(`INSERT INTO metrics_rollups VALUES (0, 60000, 'm', 's', 'fake', 'ok', '', 'forwarded', ?)`)
        .run(JSON.stringify({ ...emptyMeasures(), count: 4 }));
      old.close();

      const store = createSqliteMetricsStore(file);
      const [row] = await store.rollups(0, MINUTE_MS);
      expect(row).toMatchObject({ count: 4, dims: { mode: "forwarded", peer: "" } });
      await store.addRollup({ ...row!, count: 1, dims: { ...row!.dims, peer: "http://peer:8787" } });
      expect(await store.rollups(0, MINUTE_MS)).toHaveLength(2);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
