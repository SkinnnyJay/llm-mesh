import { z } from "zod";
import { addMeasures, emptyMeasures, LATENCY_BUCKETS_MS } from "./rollup.js";
import type { Dimension, RollupMeasures, RollupRow } from "./types.js";
import { DIMENSIONS } from "./types.js";

/** Everything a chart, a summary or a custom metric can measure. */
export const MEASURES = [
  "requests",
  "errors",
  "errorRate",
  "inputTokens",
  "outputTokens",
  "reasoningTokens",
  "tokens",
  "costUsd",
  "costReportedUsd",
  "costEstimatedUsd",
  "durationAvgMs",
  "durationP50Ms",
  "durationP95Ms",
  "durationP99Ms",
  "ttftAvgMs",
  "ttftP95Ms",
  "usageReportedShare",
  "tokensPerSecond",
  "queueAvgMs",
  "reasoningShare",
] as const;

export type Measure = (typeof MEASURES)[number];

export const MeasureSchema = z.enum(MEASURES);
export const DimensionSchema = z.enum(DIMENSIONS as [Dimension, ...Dimension[]]);

/**
 * Narrows rows to the ones a chart or custom metric is about. `outcome`
 * accepts `ok`, `error` (anything but ok), or one error code.
 */
export const RollupFilterSchema = z
  .object({
    model: z.string().max(200).optional(),
    sender: z.string().max(200).optional(),
    executor: z.string().max(100).optional(),
    outcome: z.string().max(100).optional(),
    refusal: z.string().max(100).optional(),
    mode: z.enum(["local", "forwarded", "refused", "resumed"]).optional(),
    peer: z.string().max(2_048).optional(),
  })
  .strict();

export type RollupFilter = z.infer<typeof RollupFilterSchema>;

export function matches(row: RollupRow, filter: RollupFilter = {}): boolean {
  const { dims } = row;
  if (filter.model !== undefined && dims.model !== filter.model) return false;
  if (filter.sender !== undefined && dims.sender !== filter.sender) return false;
  if (filter.executor !== undefined && dims.executor !== filter.executor) return false;
  if (filter.refusal !== undefined && dims.refusal !== filter.refusal) return false;
  if (filter.mode !== undefined && dims.mode !== filter.mode) return false;
  if (filter.peer !== undefined && dims.peer !== filter.peer) return false;
  if (filter.outcome !== undefined) {
    if (filter.outcome === "error") {
      if (dims.outcome === "ok") return false;
    } else if (dims.outcome !== filter.outcome) {
      return false;
    }
  }
  return true;
}

/** The upper bound of the bucket holding the `quantile` share of samples. */
function percentile(histogram: readonly number[], quantile: number): number {
  const total = histogram.reduce((sum, count) => sum + count, 0);
  if (total === 0) return 0;
  const target = total * quantile;
  let seen = 0;
  for (let i = 0; i < histogram.length; i += 1) {
    seen += histogram[i]!;
    if (seen >= target) {
      return LATENCY_BUCKETS_MS[i] ?? LATENCY_BUCKETS_MS.at(-1)! * 2;
    }
  }
  return LATENCY_BUCKETS_MS.at(-1)! * 2;
}

/** Measures summed over rows, with the error count rows carry only as their outcome. */
export type Totals = RollupMeasures & { errors: number };

export function measureValue(measures: Totals, measure: Measure): number {
  const { count } = measures;
  switch (measure) {
    case "requests":
      return count;
    case "errors":
      return measures.errors;
    case "errorRate":
      return count === 0 ? 0 : measures.errors / count;
    case "inputTokens":
      return measures.inputTokens;
    case "outputTokens":
      return measures.outputTokens;
    case "reasoningTokens":
      return measures.reasoningTokens;
    case "tokens":
      return measures.inputTokens + measures.outputTokens + measures.reasoningTokens;
    case "costUsd":
      return measures.costReportedUsd + measures.costEstimatedUsd;
    case "costReportedUsd":
      return measures.costReportedUsd;
    case "costEstimatedUsd":
      return measures.costEstimatedUsd;
    case "durationAvgMs":
      return count === 0 ? 0 : measures.durationSumMs / count;
    case "durationP50Ms":
      return percentile(measures.durationHistogram, 0.5);
    case "durationP95Ms":
      return percentile(measures.durationHistogram, 0.95);
    case "durationP99Ms":
      return percentile(measures.durationHistogram, 0.99);
    case "ttftAvgMs":
      return measures.ttftCount === 0 ? 0 : measures.ttftSumMs / measures.ttftCount;
    case "ttftP95Ms":
      return percentile(measures.ttftHistogram, 0.95);
    case "usageReportedShare":
      return count === 0 ? 0 : measures.usageReported / count;
    case "tokensPerSecond":
      return measures.generateSumMs === 0 ? 0 : (measures.generatedTokens * 1_000) / measures.generateSumMs;
    case "queueAvgMs":
      return measures.queueCount === 0 ? 0 : measures.queueSumMs / measures.queueCount;
    case "reasoningShare": {
      // Thinking as a share of everything the model produced.
      const produced = measures.outputTokens + measures.reasoningTokens;
      return produced === 0 ? 0 : measures.reasoningTokens / produced;
    }
  }
}

function summed(rows: readonly RollupRow[], filter: RollupFilter = {}): Totals {
  const total = { ...emptyMeasures(), errors: 0 };
  for (const row of rows) {
    if (!matches(row, filter)) continue;
    addMeasures(total, row);
    if (row.dims.outcome !== "ok") total.errors += row.count;
  }
  return total;
}

export function evaluate(
  rows: readonly RollupRow[],
  measure: Measure,
  filter: RollupFilter = {},
): number {
  return measureValue(summed(rows, filter), measure);
}

export interface SeriesQuery {
  fromMs: number;
  toMs: number;
  stepMs: number;
  measure: Measure;
  filter?: RollupFilter;
  groupBy?: Dimension;
  /** Groups beyond this many, ranked by total, are folded into `other`. */
  limit?: number;
}

export interface SeriesPoint {
  t: number;
  v: number;
}

export interface Series {
  key: string;
  points: SeriesPoint[];
}

/**
 * One line per group (or one line, ungrouped), with a point per step from
 * `fromMs`. Steps with no rows are zero, so a chart never interpolates across
 * a quiet hour as if traffic had continued.
 */
export function series(rows: readonly RollupRow[], query: SeriesQuery): Series[] {
  const steps = Math.max(1, Math.ceil((query.toMs - query.fromMs) / query.stepMs));
  const groups = new Map<string, RollupRow[][]>();
  for (const row of rows) {
    if (row.bucketMs < query.fromMs || row.bucketMs >= query.toMs) continue;
    if (!matches(row, query.filter)) continue;
    const key = query.groupBy === undefined ? "all" : row.dims[query.groupBy] || "(none)";
    const step = Math.floor((row.bucketMs - query.fromMs) / query.stepMs);
    let buckets = groups.get(key);
    if (buckets === undefined) {
      buckets = Array.from({ length: steps }, () => []);
      groups.set(key, buckets);
    }
    buckets[step]!.push(row);
  }
  if (groups.size === 0 && query.groupBy === undefined) {
    groups.set("all", Array.from({ length: steps }, () => []));
  }

  let entries = [...groups.entries()].map(([key, buckets]) => ({
    key,
    buckets,
    total: evaluate(buckets.flat(), query.measure),
  }));
  entries.sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
  const limit = query.limit ?? 8;
  if (entries.length > limit) {
    const kept = entries.slice(0, limit - 1);
    const folded = entries.slice(limit - 1);
    const other = Array.from({ length: steps }, (_, i) =>
      folded.flatMap((entry) => entry.buckets[i]!),
    );
    entries = [...kept, { key: "other", buckets: other, total: 0 }];
  }

  return entries.map(({ key, buckets }) => ({
    key,
    points: buckets.map((bucket, i) => ({
      t: query.fromMs + i * query.stepMs,
      v: evaluate(bucket, query.measure),
    })),
  }));
}

export interface TopEntry {
  key: string;
  value: number;
  requests: number;
}

/** The groups with the largest value of a measure. */
export function top(
  rows: readonly RollupRow[],
  by: Dimension,
  measure: Measure,
  limit = 10,
  filter: RollupFilter = {},
): TopEntry[] {
  const grouped = new Map<string, RollupRow[]>();
  for (const row of rows) {
    if (!matches(row, filter)) continue;
    const key = row.dims[by];
    if (key === "") continue;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }
  return [...grouped.entries()]
    .map(([key, group]) => ({
      key,
      value: evaluate(group, measure),
      requests: evaluate(group, "requests"),
    }))
    .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key))
    .slice(0, limit);
}

export interface Summary {
  requests: number;
  errors: number;
  errorRate: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  tokens: number;
  costReportedUsd: number;
  costEstimatedUsd: number;
  durationP95Ms: number;
  ttftP95Ms: number;
  usageReportedShare: number;
  tokensPerSecond: number;
  queueAvgMs: number;
  reasoningShare: number;
  activeSenders: number;
  models: string[];
  /** Requests by where they went: run here, forwarded, refused, or resumed. */
  byMode: Record<string, number>;
  /** Refusals by reason code. */
  refusals: Record<string, number>;
}

export function summarize(rows: readonly RollupRow[], filter: RollupFilter = {}): Summary {
  const total = summed(rows, filter);
  const senders = new Set<string>();
  const models = new Set<string>();
  const byMode: Record<string, number> = {};
  const refusals: Record<string, number> = {};
  for (const row of rows) {
    if (!matches(row, filter)) continue;
    senders.add(row.dims.sender);
    if (row.dims.model !== "") models.add(row.dims.model);
    byMode[row.dims.mode] = (byMode[row.dims.mode] ?? 0) + row.count;
    if (row.dims.refusal !== "") refusals[row.dims.refusal] = (refusals[row.dims.refusal] ?? 0) + row.count;
  }
  return {
    requests: total.count,
    errors: total.errors,
    errorRate: measureValue(total, "errorRate"),
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    reasoningTokens: total.reasoningTokens,
    tokens: measureValue(total, "tokens"),
    costReportedUsd: total.costReportedUsd,
    costEstimatedUsd: total.costEstimatedUsd,
    durationP95Ms: measureValue(total, "durationP95Ms"),
    ttftP95Ms: measureValue(total, "ttftP95Ms"),
    usageReportedShare: measureValue(total, "usageReportedShare"),
    tokensPerSecond: measureValue(total, "tokensPerSecond"),
    queueAvgMs: measureValue(total, "queueAvgMs"),
    reasoningShare: measureValue(total, "reasoningShare"),
    activeSenders: senders.size,
    models: [...models].sort(),
    byMode,
    refusals,
  };
}

