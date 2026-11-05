import { estimateCost, type PriceTable } from "./documents.js";
import { rollupOf } from "./rollup.js";
import type { InteractionRecord, MetricsStore } from "./types.js";

/** How many recent interactions the debug views can see. */
export const DEFAULT_RECENT_INTERACTIONS = 1_000;

/** Counters since the process started, for Prometheus, which wants monotonic totals. */
export interface LiveCounters {
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costReportedUsd: number;
  costEstimatedUsd: number;
  durationSumMs: number;
  byOutcome: Record<string, number>;
  byRefusal: Record<string, number>;
}

export interface RecentFilter {
  sender?: string;
  model?: string;
  outcome?: string;
  executor?: string;
  sessionId?: string;
}

export interface MetricsRecorder {
  /** Records one finished request. The store write happens in the background. */
  record(record: InteractionRecord): void;
  /** Newest first. */
  recent(limit?: number, filter?: RecentFilter): InteractionRecord[];
  find(requestId: string): InteractionRecord | undefined;
  subscribe(listener: (record: InteractionRecord) => void): () => void;
  counters(): LiveCounters;
  /** Resolves once every record so far is in the store. */
  flush(): Promise<void>;
  readonly store: MetricsStore;
}

export interface MetricsRecorderOptions {
  store: MetricsStore;
  /** Read on every record, so a price change applies to the next request. */
  prices?: () => PriceTable;
  recentLimit?: number;
  /** Called when a store write fails, which must not take the node down. */
  onError?: (error: unknown) => void;
}

function matchesRecent(record: InteractionRecord, filter: RecentFilter): boolean {
  if (filter.sender !== undefined && record.sender !== filter.sender) return false;
  if (filter.model !== undefined && record.model !== filter.model) return false;
  if (filter.executor !== undefined && record.executor !== filter.executor) return false;
  if (filter.sessionId !== undefined && record.sessionId !== filter.sessionId) return false;
  if (filter.outcome !== undefined) {
    const outcome = record.outcome === "completed" ? "ok" : (record.errorCode ?? "error");
    if (filter.outcome === "error" ? outcome === "ok" : outcome !== filter.outcome) return false;
  }
  return true;
}

export function createMetricsRecorder(options: MetricsRecorderOptions): MetricsRecorder {
  const limit = options.recentLimit ?? DEFAULT_RECENT_INTERACTIONS;
  const recent: InteractionRecord[] = [];
  const listeners = new Set<(record: InteractionRecord) => void>();
  const counters: LiveCounters = {
    requests: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    costReportedUsd: 0,
    costEstimatedUsd: 0,
    durationSumMs: 0,
    byOutcome: {},
    byRefusal: {},
  };
  // Writes are chained so they reach the store in order, and so flush() has
  // one promise to wait on.
  let writes: Promise<void> = Promise.resolve();

  return {
    store: options.store,
    record(input) {
      const estimate =
        input.costUsd === undefined ? estimateCost(input, options.prices?.() ?? {}) : undefined;
      const record: InteractionRecord =
        estimate === undefined ? input : { ...input, estimatedCostUsd: estimate };

      recent.unshift(record);
      if (recent.length > limit) recent.length = limit;

      const outcome = record.outcome === "completed" ? "ok" : (record.errorCode ?? "error");
      counters.requests += 1;
      if (outcome !== "ok") counters.errors += 1;
      counters.inputTokens += record.inputTokens ?? 0;
      counters.outputTokens += record.outputTokens ?? 0;
      counters.reasoningTokens += record.reasoningTokens ?? 0;
      counters.costReportedUsd += record.costUsd ?? 0;
      counters.costEstimatedUsd += record.estimatedCostUsd ?? 0;
      counters.durationSumMs += Math.max(0, record.finishedAtMs - record.receivedAtMs);
      counters.byOutcome[outcome] = (counters.byOutcome[outcome] ?? 0) + 1;
      if (record.refusal !== undefined) {
        counters.byRefusal[record.refusal] = (counters.byRefusal[record.refusal] ?? 0) + 1;
      }

      const row = rollupOf(record);
      writes = writes
        .then(() => options.store.addRollup(row))
        .catch((error: unknown) => options.onError?.(error));

      for (const listener of listeners) {
        try {
          listener(record);
        } catch (error) {
          options.onError?.(error);
        }
      }
    },
    recent(count = 100, filter = {}) {
      return recent.filter((record) => matchesRecent(record, filter)).slice(0, count);
    },
    find(requestId) {
      return recent.find((record) => record.requestId === requestId);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    counters() {
      return structuredClone(counters);
    },
    flush() {
      return writes;
    },
  };
}
