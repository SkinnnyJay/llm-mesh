import {
  addMeasures,
  emptyMeasures,
  type AuditEntry,
  type MetricsStore,
  type RollupMeasures,
  type RollupRow,
  type StoredChunk,
} from "@mesh/metrics";
import type BetterSqlite3 from "better-sqlite3";

interface RollupRecord {
  bucket_ms: number;
  width_ms: number;
  model: string;
  sender: string;
  executor: string;
  outcome: string;
  refusal: string;
  mode: string;
  measures: string;
}

function toRow(record: RollupRecord): RollupRow {
  return {
    ...(JSON.parse(record.measures) as RollupMeasures),
    bucketMs: record.bucket_ms,
    widthMs: record.width_ms,
    dims: {
      model: record.model,
      sender: record.sender,
      executor: record.executor,
      outcome: record.outcome,
      refusal: record.refusal,
      mode: record.mode as RollupRow["dims"]["mode"],
    },
  };
}

function measuresOf(row: RollupRow): RollupMeasures {
  const measures = emptyMeasures();
  addMeasures(measures, row);
  return measures;
}

/**
 * The admin console's metrics, in the node's own SQLite file beside its
 * sessions. Rollups are keyed by bucket and dimensions; their measures are a
 * JSON column, merged inside a transaction so two writes to one minute add up.
 */
export function buildMetricsStore(sqlite: BetterSqlite3.Database): MetricsStore {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS metrics_rollups (
      bucket_ms INTEGER NOT NULL,
      width_ms INTEGER NOT NULL,
      model TEXT NOT NULL,
      sender TEXT NOT NULL,
      executor TEXT NOT NULL,
      outcome TEXT NOT NULL,
      refusal TEXT NOT NULL,
      mode TEXT NOT NULL,
      measures TEXT NOT NULL,
      PRIMARY KEY (bucket_ms, model, sender, executor, outcome, refusal, mode)
    );
    CREATE TABLE IF NOT EXISTS metrics_chunks (
      start_ms INTEGER PRIMARY KEY,
      end_ms INTEGER NOT NULL,
      data BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS metrics_documents (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS metrics_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry TEXT NOT NULL
    );
  `);

  const selectOne = sqlite.prepare<[number, string, string, string, string, string, string], RollupRecord>(
    `SELECT * FROM metrics_rollups
     WHERE bucket_ms = ? AND model = ? AND sender = ? AND executor = ? AND outcome = ? AND refusal = ? AND mode = ?`,
  );
  const upsert = sqlite.prepare(
    `INSERT INTO metrics_rollups (bucket_ms, width_ms, model, sender, executor, outcome, refusal, mode, measures)
     VALUES (@bucket_ms, @width_ms, @model, @sender, @executor, @outcome, @refusal, @mode, @measures)
     ON CONFLICT (bucket_ms, model, sender, executor, outcome, refusal, mode)
     DO UPDATE SET measures = excluded.measures`,
  );
  const selectRange = sqlite.prepare<[number, number], RollupRecord>(
    `SELECT * FROM metrics_rollups WHERE bucket_ms >= ? AND bucket_ms < ? ORDER BY bucket_ms`,
  );
  const deleteBefore = sqlite.prepare(`DELETE FROM metrics_rollups WHERE bucket_ms < ?`);
  const selectOldest = sqlite.prepare<[], { oldest: number | null }>(
    `SELECT MIN(bucket_ms) AS oldest FROM metrics_rollups`,
  );
  const putChunk = sqlite.prepare(
    `INSERT INTO metrics_chunks (start_ms, end_ms, data) VALUES (?, ?, ?)
     ON CONFLICT (start_ms) DO UPDATE SET end_ms = excluded.end_ms, data = excluded.data`,
  );
  const selectChunks = sqlite.prepare<[number, number], { start_ms: number; end_ms: number; data: Buffer }>(
    `SELECT * FROM metrics_chunks WHERE start_ms < ? AND end_ms > ? ORDER BY start_ms`,
  );
  const pruneChunks = sqlite.prepare(
    `DELETE FROM metrics_chunks WHERE start_ms NOT IN
       (SELECT start_ms FROM metrics_chunks ORDER BY start_ms DESC LIMIT ?)`,
  );
  const getDocument = sqlite.prepare<[string], { value: string }>(
    `SELECT value FROM metrics_documents WHERE key = ?`,
  );
  const putDocument = sqlite.prepare(
    `INSERT INTO metrics_documents (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  );
  const appendAudit = sqlite.prepare(`INSERT INTO metrics_audit (entry) VALUES (?)`);
  const selectAudit = sqlite.prepare<[number], { entry: string }>(
    `SELECT entry FROM metrics_audit ORDER BY id DESC LIMIT ?`,
  );

  const merge = sqlite.transaction((row: RollupRow) => {
    const { dims } = row;
    const existing = selectOne.get(
      row.bucketMs,
      dims.model,
      dims.sender,
      dims.executor,
      dims.outcome,
      dims.refusal,
      dims.mode,
    );
    const measures = measuresOf(row);
    if (existing !== undefined) addMeasures(measures, toRow(existing));
    upsert.run({
      bucket_ms: row.bucketMs,
      width_ms: row.widthMs,
      ...dims,
      measures: JSON.stringify(measures),
    });
  });

  return {
    async addRollup(row) {
      merge(row);
    },
    async rollups(fromMs, toMs) {
      return selectRange.all(fromMs, toMs).map(toRow);
    },
    async deleteRollupsBefore(ms) {
      return deleteBefore.run(ms).changes;
    },
    async oldestRollupMs() {
      return selectOldest.get()?.oldest ?? null;
    },
    async putChunk(chunk: StoredChunk) {
      putChunk.run(chunk.startMs, chunk.endMs, Buffer.from(chunk.data));
    },
    async chunks(fromMs, toMs) {
      return selectChunks.all(toMs, fromMs).map((record) => ({
        startMs: record.start_ms,
        endMs: record.end_ms,
        data: new Uint8Array(record.data),
      }));
    },
    async pruneChunks(keep) {
      return pruneChunks.run(keep).changes;
    },
    async getDocument(key) {
      const record = getDocument.get(key);
      return record === undefined ? null : (JSON.parse(record.value) as unknown);
    },
    async putDocument(key, value) {
      putDocument.run(key, JSON.stringify(value));
    },
    async appendAudit(entry: AuditEntry) {
      appendAudit.run(JSON.stringify(entry));
    },
    async audit(limit) {
      return selectAudit.all(limit).map((record) => JSON.parse(record.entry) as AuditEntry);
    },
  };
}
