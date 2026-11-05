/**
 * What a node remembers about each request it handled. Metadata only: there is
 * deliberately no field that could hold a prompt, an output, a thought or a
 * transcript (invariant 9), and the property test in this package's suite
 * holds every record to that.
 */

export type Outcome = "completed" | "failed";

/** Where the work went: run here, handed to a peer, refused, or replayed from cache. */
export type PlacementMode = "local" | "forwarded" | "refused" | "resumed";

/** One peer placement considered, and why it was or was not a candidate. */
export interface PlacementCandidate {
  peer: string;
  decision: "eligible" | "excluded";
  reason?: string;
}

/** One peer the node tried while forwarding, in order. */
export interface PlacementAttempt {
  peer: string;
  outcome: "served" | "skipped" | "dial-failed" | "refused" | "failed";
  reason?: string;
}

export interface InteractionPlacement {
  mode: PlacementMode;
  /** The peer that served a forwarded request. */
  peer?: string;
  candidates?: PlacementCandidate[];
  attempts?: PlacementAttempt[];
}

/** When each step of handling a request happened, as far as it got. */
export interface InteractionPhases {
  admittedAtMs?: number;
  placedAtMs?: number;
  executorStartAtMs?: number;
  checkpointAtMs?: number;
}

export interface InteractionRecord {
  requestId: string;
  sessionId?: string;
  /** Who signed the request. Unverified when admission refused it before checking. */
  sender: string;
  senderVerified: boolean;
  receivedAtMs: number;
  finishedAtMs: number;
  firstTokenAtMs?: number;
  outcome: Outcome;
  errorCode?: string;
  /** Why the node refused, as a stable reason code such as `quota.rate`. */
  refusal?: string;
  executor?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  loadMs?: number;
  promptMs?: number;
  generateMs?: number;
  /** Cost the model reported. Never an estimate (ADR 0026). */
  costUsd?: number;
  /** Cost estimated from the operator's price table, for a model that reported none. */
  estimatedCostUsd?: number;
  /**
   * Who reported the usage figures: this node's own executor, or a peer that
   * ran the work, whose figures are its claim (invariant 2).
   */
  usageSource?: "executor" | "peer";
  /** Token events streamed, a count only. */
  outputEvents: number;
  placement: InteractionPlacement;
  phases: InteractionPhases;
}

/** The fields a rollup groups by. */
export interface RollupDimensions {
  model: string;
  sender: string;
  executor: string;
  /** `ok`, or the error code. */
  outcome: string;
  /** The refusal reason code, or empty. */
  refusal: string;
  mode: PlacementMode;
  /**
   * The peer that served a forwarded request, or empty. It lets a console
   * watching both nodes count that request once, where it ran.
   */
  peer: string;
}

export type Dimension = keyof RollupDimensions;

export const DIMENSIONS: readonly Dimension[] = [
  "model",
  "sender",
  "executor",
  "outcome",
  "refusal",
  "mode",
  "peer",
];

/** Sums for one time bucket and one combination of dimensions. */
export interface RollupMeasures {
  count: number;
  /** Requests whose model reported usage at all. */
  usageReported: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costReportedUsd: number;
  costEstimatedUsd: number;
  durationSumMs: number;
  ttftSumMs: number;
  ttftCount: number;
  /** Output tokens, and the time spent generating them, for requests where both are known. */
  generatedTokens: number;
  generateSumMs: number;
  /** Time from admission to the executor starting or the request being forwarded. */
  queueSumMs: number;
  queueCount: number;
  /** Counts per {@link LATENCY_BUCKETS_MS} bucket, plus one overflow bucket. */
  durationHistogram: number[];
  ttftHistogram: number[];
}

export interface RollupRow extends RollupMeasures {
  /** Start of the bucket. */
  bucketMs: number;
  /** Bucket width: a minute for fresh data, an hour inside a compressed chunk. */
  widthMs: number;
  dims: RollupDimensions;
}

/** A compressed span of hourly rollups that aged out of the per-minute table. */
export interface StoredChunk {
  startMs: number;
  endMs: number;
  /** gzip of the JSON array of hourly rows. */
  data: Uint8Array;
}

export interface AuditEntry {
  atMs: number;
  actor: string;
  action: string;
  target: string;
  before?: unknown;
  after?: unknown;
}

/**
 * Where a node keeps its metrics. One per node; the in-memory version is in
 * this package, the SQLite one beside the session store, and both answer to
 * the same contract suite.
 */
export interface MetricsStore {
  /** Adds a row's measures to the stored row with the same bucket and dimensions. */
  addRollup(row: RollupRow): Promise<void>;
  /** Per-minute rows whose bucket starts in `[fromMs, toMs)`. */
  rollups(fromMs: number, toMs: number): Promise<RollupRow[]>;
  /** Deletes per-minute rows that start before `ms`, and says how many went. */
  deleteRollupsBefore(ms: number): Promise<number>;
  oldestRollupMs(): Promise<number | null>;
  putChunk(chunk: StoredChunk): Promise<void>;
  /** Chunks that overlap `[fromMs, toMs)`, oldest first. */
  chunks(fromMs: number, toMs: number): Promise<StoredChunk[]>;
  /** Keeps the newest `keep` chunks and deletes the rest. */
  pruneChunks(keep: number): Promise<number>;
  getDocument(key: string): Promise<unknown | null>;
  putDocument(key: string, value: unknown): Promise<void>;
  appendAudit(entry: AuditEntry): Promise<void>;
  /** Newest first. */
  audit(limit: number): Promise<AuditEntry[]>;
}
