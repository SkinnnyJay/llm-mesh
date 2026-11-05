import type {
  Dimension,
  InteractionRecord,
  RollupDimensions,
  RollupMeasures,
  RollupRow,
} from "./types.js";

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/**
 * Upper bounds of the latency histogram buckets. Percentiles read from them are
 * estimates, accurate to the bucket, which is the trade for rollups whose size
 * does not grow with traffic.
 */
export const LATENCY_BUCKETS_MS: readonly number[] = [
  100, 250, 500, 1_000, 2_000, 5_000, 10_000, 30_000, 60_000, 120_000,
];

const emptyHistogram = (): number[] => Array<number>(LATENCY_BUCKETS_MS.length + 1).fill(0);

function bucketIndex(ms: number): number {
  const index = LATENCY_BUCKETS_MS.findIndex((bound) => ms <= bound);
  return index === -1 ? LATENCY_BUCKETS_MS.length : index;
}

export function emptyMeasures(): RollupMeasures {
  return {
    count: 0,
    usageReported: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    costReportedUsd: 0,
    costEstimatedUsd: 0,
    durationSumMs: 0,
    ttftSumMs: 0,
    ttftCount: 0,
    generatedTokens: 0,
    generateSumMs: 0,
    queueSumMs: 0,
    queueCount: 0,
    durationHistogram: emptyHistogram(),
    ttftHistogram: emptyHistogram(),
  };
}

/** The rollup sender for every request whose signature was never checked. */
export const UNVERIFIED_SENDER = "(unverified)";

export function dimensionsOf(record: InteractionRecord): RollupDimensions {
  return {
    model: record.model ?? "",
    // A sender admission never verified is whatever the envelope claimed. One
    // bucket for all of them keeps an unauthenticated client from minting a
    // rollup row per invented name.
    sender: record.senderVerified ? record.sender : UNVERIFIED_SENDER,
    executor: record.executor ?? "",
    outcome: record.outcome === "completed" ? "ok" : (record.errorCode ?? "error"),
    refusal: record.refusal ?? "",
    mode: record.placement.mode,
    peer: record.placement.mode === "forwarded" ? (record.placement.peer ?? "") : "",
  };
}

const floorTo = (ms: number, width: number): number => Math.floor(ms / width) * width;

/** The one-request rollup row a record contributes to its minute. */
export function rollupOf(record: InteractionRecord): RollupRow {
  const measures = emptyMeasures();
  const duration = Math.max(0, record.finishedAtMs - record.receivedAtMs);
  measures.count = 1;
  const reported =
    record.inputTokens !== undefined ||
    record.outputTokens !== undefined ||
    record.reasoningTokens !== undefined;
  measures.usageReported = reported ? 1 : 0;
  measures.inputTokens = record.inputTokens ?? 0;
  measures.outputTokens = record.outputTokens ?? 0;
  measures.reasoningTokens = record.reasoningTokens ?? 0;
  measures.costReportedUsd = record.costUsd ?? 0;
  measures.costEstimatedUsd = record.estimatedCostUsd ?? 0;
  measures.durationSumMs = duration;
  measures.durationHistogram[bucketIndex(duration)]! += 1;
  if (record.firstTokenAtMs !== undefined) {
    const ttft = Math.max(0, record.firstTokenAtMs - record.receivedAtMs);
    measures.ttftSumMs = ttft;
    measures.ttftCount = 1;
    measures.ttftHistogram[bucketIndex(ttft)]! += 1;
  }
  // The model's own generation time when it reported one, else the span from
  // the first token to the end, which is what a caller saw it stream.
  const generateMs =
    record.generateMs ??
    (record.firstTokenAtMs === undefined ? undefined : record.finishedAtMs - record.firstTokenAtMs);
  if (record.outputTokens !== undefined && record.outputTokens > 0 && generateMs !== undefined && generateMs > 0) {
    measures.generatedTokens = record.outputTokens;
    measures.generateSumMs = generateMs;
  }
  const { admittedAtMs, executorStartAtMs, placedAtMs } = record.phases;
  const startedAtMs = executorStartAtMs ?? placedAtMs;
  if (admittedAtMs !== undefined && startedAtMs !== undefined) {
    measures.queueSumMs = Math.max(0, startedAtMs - admittedAtMs);
    measures.queueCount = 1;
  }
  return {
    bucketMs: floorTo(record.receivedAtMs, MINUTE_MS),
    widthMs: MINUTE_MS,
    dims: dimensionsOf(record),
    ...measures,
  };
}

/** Adds `from`'s measures into `into`, in place. */
export function addMeasures(into: RollupMeasures, from: RollupMeasures): void {
  into.count += from.count;
  into.usageReported += from.usageReported;
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.reasoningTokens += from.reasoningTokens;
  into.costReportedUsd += from.costReportedUsd;
  into.costEstimatedUsd += from.costEstimatedUsd;
  into.durationSumMs += from.durationSumMs;
  into.ttftSumMs += from.ttftSumMs;
  into.ttftCount += from.ttftCount;
  // Rows stored before these measures existed have none of them.
  into.generatedTokens += from.generatedTokens ?? 0;
  into.generateSumMs += from.generateSumMs ?? 0;
  into.queueSumMs += from.queueSumMs ?? 0;
  into.queueCount += from.queueCount ?? 0;
  for (let i = 0; i < into.durationHistogram.length; i += 1) {
    into.durationHistogram[i]! += from.durationHistogram[i] ?? 0;
    into.ttftHistogram[i]! += from.ttftHistogram[i] ?? 0;
  }
}

export function cloneRow(row: RollupRow): RollupRow {
  return {
    ...emptyMeasures(),
    ...row,
    dims: { ...row.dims },
    durationHistogram: [...row.durationHistogram],
    ttftHistogram: [...row.ttftHistogram],
  };
}

/** Identifies a row by bucket and dimensions, so equal rows merge. */
export function rowKey(row: Pick<RollupRow, "bucketMs" | "dims">): string {
  const { dims } = row;
  return JSON.stringify([
    row.bucketMs,
    dims.model,
    dims.sender,
    dims.executor,
    dims.outcome,
    dims.refusal,
    dims.mode,
    dims.peer,
  ]);
}

/**
 * Re-buckets rows to a wider width, merging rows that land in the same bucket
 * with the same dimensions. Used to turn a window of minutes into hours.
 */
export function rebucket(rows: readonly RollupRow[], widthMs: number): RollupRow[] {
  const merged = new Map<string, RollupRow>();
  for (const row of rows) {
    const bucketMs = floorTo(row.bucketMs, widthMs);
    const key = rowKey({ bucketMs, dims: row.dims });
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, { ...cloneRow(row), bucketMs, widthMs });
    } else {
      addMeasures(existing, row);
    }
  }
  return [...merged.values()].sort((a, b) => a.bucketMs - b.bucketMs);
}

export function dimensionValue(row: RollupRow, dimension: Dimension): string {
  return row.dims[dimension];
}
