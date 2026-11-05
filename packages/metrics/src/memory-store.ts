import { addMeasures, cloneRow, rowKey } from "./rollup.js";
import type { AuditEntry, MetricsStore, RollupRow, StoredChunk } from "./types.js";

/** For tests and for nodes that keep no history across restarts. */
export function createMemoryMetricsStore(): MetricsStore {
  const rows = new Map<string, RollupRow>();
  const chunks: StoredChunk[] = [];
  const documents = new Map<string, string>();
  const audit: AuditEntry[] = [];

  return {
    async addRollup(row) {
      const key = rowKey(row);
      const existing = rows.get(key);
      if (existing === undefined) rows.set(key, cloneRow(row));
      else addMeasures(existing, row);
    },
    async rollups(fromMs, toMs) {
      return [...rows.values()]
        .filter((row) => row.bucketMs >= fromMs && row.bucketMs < toMs)
        .sort((a, b) => a.bucketMs - b.bucketMs)
        .map(cloneRow);
    },
    async deleteRollupsBefore(ms) {
      let deleted = 0;
      for (const [key, row] of rows) {
        if (row.bucketMs < ms) {
          rows.delete(key);
          deleted += 1;
        }
      }
      return deleted;
    },
    async oldestRollupMs() {
      let oldest: number | null = null;
      for (const row of rows.values()) {
        if (oldest === null || row.bucketMs < oldest) oldest = row.bucketMs;
      }
      return oldest;
    },
    async putChunk(chunk) {
      const index = chunks.findIndex((existing) => existing.startMs === chunk.startMs);
      const copy = { ...chunk, data: Uint8Array.from(chunk.data) };
      if (index === -1) chunks.push(copy);
      else chunks[index] = copy;
      chunks.sort((a, b) => a.startMs - b.startMs);
    },
    async chunks(fromMs, toMs) {
      return chunks
        .filter((chunk) => chunk.startMs < toMs && chunk.endMs > fromMs)
        .map((chunk) => ({ ...chunk, data: Uint8Array.from(chunk.data) }));
    },
    async pruneChunks(keep) {
      const excess = Math.max(0, chunks.length - keep);
      chunks.splice(0, excess);
      return excess;
    },
    async getDocument(key) {
      const value = documents.get(key);
      return value === undefined ? null : (JSON.parse(value) as unknown);
    },
    async putDocument(key, value) {
      documents.set(key, JSON.stringify(value));
    },
    async appendAudit(entry) {
      audit.push(JSON.parse(JSON.stringify(entry)) as AuditEntry);
    },
    async audit(limit) {
      return audit.slice(-limit).reverse();
    },
  };
}
