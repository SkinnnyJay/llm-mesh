import { gunzipSync, gzipSync } from "node:zlib";
import { DAY_MS, HOUR_MS, rebucket } from "./rollup.js";
import type { MetricsStore, RollupRow, StoredChunk } from "./types.js";

export interface RetentionPolicy {
  /** Days of per-minute rollups kept. `MESH_ADMIN_RETENTION_DAYS`, default 7. */
  retentionDays: number;
  /** Days of history in one compressed chunk. `MESH_ADMIN_CHUNK_DAYS`, default 7. */
  chunkDays: number;
  /** Newest chunks kept. `MESH_ADMIN_ARCHIVE_CHUNKS`, default 52. */
  archiveChunks: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = {
  retentionDays: 7,
  chunkDays: 7,
  archiveChunks: 52,
};

export function encodeChunk(rows: readonly RollupRow[]): Uint8Array {
  return gzipSync(Buffer.from(JSON.stringify(rows), "utf8"));
}

export function decodeChunk(chunk: StoredChunk): RollupRow[] {
  const rows = JSON.parse(gunzipSync(Buffer.from(chunk.data)).toString("utf8")) as RollupRow[];
  // Chunks written by 1.7.0 predate the peer dimension.
  for (const row of rows) row.dims.peer ??= "";
  return rows;
}

export interface RetentionResult {
  chunksWritten: number;
  rowsCompacted: number;
  chunksPruned: number;
}

/**
 * Moves every complete chunk-sized window that has aged past the retention
 * window out of the per-minute table and into one gzip chunk at hourly
 * resolution, then keeps only the newest `archiveChunks` chunks.
 *
 * Windows are aligned to the epoch, so a window is written once and never
 * straddles two chunks. A window is compacted only when all of it is older
 * than the retention boundary, so per-minute data lives between
 * `retentionDays` and `retentionDays + chunkDays`.
 */
export async function applyRetention(
  store: MetricsStore,
  nowMs: number,
  policy: RetentionPolicy = DEFAULT_RETENTION,
): Promise<RetentionResult> {
  const boundary = nowMs - policy.retentionDays * DAY_MS;
  const chunkMs = policy.chunkDays * DAY_MS;
  const result: RetentionResult = { chunksWritten: 0, rowsCompacted: 0, chunksPruned: 0 };

  for (let oldest = await store.oldestRollupMs(); oldest !== null; ) {
    const startMs = Math.floor(oldest / chunkMs) * chunkMs;
    const endMs = startMs + chunkMs;
    if (endMs > boundary) break;
    // Built from the window's minutes alone and written over any chunk already
    // there: a run interrupted between writing the chunk and deleting the
    // minutes then rebuilds the same chunk instead of counting them twice.
    // Records are stamped when they arrive, so no minute lands in a window
    // after its chunk has been written.
    const rows = await store.rollups(startMs, endMs);
    await store.putChunk({ startMs, endMs, data: encodeChunk(rebucket(rows, HOUR_MS)) });
    result.rowsCompacted += await store.deleteRollupsBefore(endMs);
    result.chunksWritten += 1;
    oldest = await store.oldestRollupMs();
  }

  result.chunksPruned = await store.pruneChunks(policy.archiveChunks);
  return result;
}

/**
 * Every rollup row covering `[fromMs, toMs)`: per-minute rows where they still
 * exist, and hourly rows from compressed chunks before that.
 */
export async function readRollups(
  store: MetricsStore,
  fromMs: number,
  toMs: number,
): Promise<RollupRow[]> {
  const minutes = await store.rollups(fromMs, toMs);
  const chunks = await store.chunks(fromMs, toMs);
  const hours = chunks
    .flatMap(decodeChunk)
    .filter((row) => row.bucketMs >= fromMs && row.bucketMs < toMs);
  return [...hours, ...minutes];
}
