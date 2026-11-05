import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeMetricsStoreContract } from "@mesh/testing/metrics-store-contract";
import { afterEach } from "vitest";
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
