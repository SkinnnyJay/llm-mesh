import { describe, expect, it } from "vitest";
import {
  applyRetention,
  createMemoryMetricsStore,
  createMetricsRecorder,
  DAY_MS,
  estimateCost,
  evaluateAlert,
  HOUR_MS,
  MINUTE_MS,
  readRollups,
  rebucket,
  renderPrometheus,
  rollupOf,
  series,
  summarize,
  top,
  type InteractionRecord,
} from "../src/index.js";

let counter = 0;
/** An override set to undefined removes that field, as a record that never had it. */
type Overrides = { [K in keyof InteractionRecord]?: InteractionRecord[K] | undefined };

function record(overrides: Overrides = {}): InteractionRecord {
  counter += 1;
  const merged: Overrides = {
    requestId: `req_${counter}`,
    sessionId: "session_1",
    sender: "alice",
    senderVerified: true,
    receivedAtMs: 0,
    finishedAtMs: 400,
    firstTokenAtMs: 120,
    outcome: "completed",
    executor: "ollama",
    model: "llama3.2",
    inputTokens: 10,
    outputTokens: 20,
    outputEvents: 20,
    usageSource: "executor",
    placement: { mode: "local" },
    phases: {},
    ...overrides,
  };
  for (const key of Object.keys(merged) as (keyof InteractionRecord)[]) {
    if (merged[key] === undefined) delete merged[key];
  }
  return merged as InteractionRecord;
}

describe("rollups", () => {
  it("measures generation speed, queue wait and thinking share", () => {
    const rows = [
      // 100 tokens over a reported second of generation.
      rollupOf(record({ outputTokens: 100, generateMs: 1_000, reasoningTokens: 25, phases: { admittedAtMs: 0, executorStartAtMs: 10 }, receivedAtMs: 0, finishedAtMs: 2_000 })),
      // No generation time reported: the stream from first token to the end, 50 tokens in 500ms.
      rollupOf(record({ outputTokens: 50, receivedAtMs: 0, firstTokenAtMs: 500, finishedAtMs: 1_000, phases: { admittedAtMs: 0, placedAtMs: 30 } })),
    ];
    const summary = summarize(rows);
    expect(summary.tokensPerSecond).toBeCloseTo(100);
    expect(summary.queueAvgMs).toBe(20);
    expect(summary.reasoningShare).toBeCloseTo(25 / 175);
  });

  it("reads rows stored before the newer measures existed as zero, not NaN", () => {
    const old = rollupOf(record()) as unknown as Record<string, unknown>;
    for (const key of ["generatedTokens", "generateSumMs", "queueSumMs", "queueCount"]) delete old[key];
    const [merged] = rebucket([old as never, rollupOf(record())], 60 * 60_000);
    expect(Number.isNaN(merged!.queueSumMs)).toBe(false);
  });

  it("files every unverified sender under one name, so a client cannot mint rows", () => {
    const rows = ["mallory-1", "mallory-2"].map((sender) => rollupOf(record({ sender, senderVerified: false })));
    expect(rows.map((row) => row.dims.sender)).toEqual(["(unverified)", "(unverified)"]);
  });

  it("puts a record in its minute with its dimensions and measures", () => {
    const row = rollupOf(record({ receivedAtMs: 90_000, finishedAtMs: 90_400, firstTokenAtMs: 90_120 }));

    expect(row).toMatchObject({
      bucketMs: MINUTE_MS,
      widthMs: MINUTE_MS,
      count: 1,
      usageReported: 1,
      inputTokens: 10,
      outputTokens: 20,
      durationSumMs: 400,
      ttftSumMs: 120,
      ttftCount: 1,
      dims: { model: "llama3.2", sender: "alice", executor: "ollama", outcome: "ok", mode: "local" },
    });
  });

  it("keeps an unreported figure out of the usage share", () => {
    const row = rollupOf(record({ inputTokens: undefined, outputTokens: undefined }));

    expect(row.usageReported).toBe(0);
    expect(row.inputTokens).toBe(0);
  });

  it("files a failure under its error code and refusal reason", () => {
    const row = rollupOf(
      record({ outcome: "failed", errorCode: "RESOURCE_EXCEEDED", refusal: "quota.rate" }),
    );

    expect(row.dims).toMatchObject({ outcome: "RESOURCE_EXCEEDED", refusal: "quota.rate" });
  });
});

describe("queries", () => {
  const rows = [
    rollupOf(record({ receivedAtMs: 0, finishedAtMs: 300 })),
    rollupOf(record({ receivedAtMs: 10_000, finishedAtMs: 13_000, sender: "bob", model: "qwen3" })),
    rollupOf(
      record({ receivedAtMs: 70_000, finishedAtMs: 70_100, outcome: "failed", errorCode: "EXPIRED" }),
    ),
  ];

  it("summarizes totals, errors and active senders", () => {
    expect(summarize(rows)).toMatchObject({
      requests: 3,
      errors: 1,
      inputTokens: 30,
      outputTokens: 60,
      tokens: 90,
      activeSenders: 2,
      models: ["llama3.2", "qwen3"],
    });
  });

  it("charts one point per step, with zeros for quiet steps", () => {
    const [line] = series(rows, {
      fromMs: 0,
      toMs: 3 * MINUTE_MS,
      stepMs: MINUTE_MS,
      measure: "requests",
    });

    expect(line!.points).toEqual([
      { t: 0, v: 2 },
      { t: MINUTE_MS, v: 1 },
      { t: 2 * MINUTE_MS, v: 0 },
    ]);
  });

  it("splits a chart by a dimension, biggest first", () => {
    const lines = series(rows, {
      fromMs: 0,
      toMs: 2 * MINUTE_MS,
      stepMs: 2 * MINUTE_MS,
      measure: "tokens",
      groupBy: "sender",
    });

    expect(lines.map((line) => [line.key, line.points[0]!.v])).toEqual([
      ["alice", 60],
      ["bob", 30],
    ]);
  });

  it("filters to errors", () => {
    expect(summarize(rows, { outcome: "error" }).requests).toBe(1);
    expect(summarize(rows, { outcome: "ok" }).requests).toBe(2);
  });

  it("ranks the top token users", () => {
    expect(top(rows, "sender", "tokens")).toEqual([
      { key: "alice", value: 60, requests: 2 },
      { key: "bob", value: 30, requests: 1 },
    ]);
  });

  it("reads p95 latency from the histogram bucket", () => {
    // 300ms, 3000ms and 100ms: the 95th percentile falls in the 5s bucket.
    expect(summarize(rows).durationP95Ms).toBe(5_000);
  });
});

describe("retention", () => {
  const policy = { retentionDays: 7, chunkDays: 7, archiveChunks: 2 };

  it("compacts aged-out weeks into hourly chunks with the same totals", async () => {
    const store = createMemoryMetricsStore();
    // Ninety minutes of traffic at the start of week zero.
    for (let minute = 0; minute < 90; minute += 1) {
      await store.addRollup(rollupOf(record({ receivedAtMs: minute * MINUTE_MS, finishedAtMs: minute * MINUTE_MS + 50 })));
    }
    const before = summarize(await readRollups(store, 0, 7 * DAY_MS));

    const result = await applyRetention(store, 14 * DAY_MS + 1, policy);

    expect(result).toMatchObject({ chunksWritten: 1, rowsCompacted: 90 });
    expect(await store.oldestRollupMs()).toBeNull();
    const after = await readRollups(store, 0, 7 * DAY_MS);
    expect(after.every((row) => row.widthMs === HOUR_MS)).toBe(true);
    expect(after).toHaveLength(2);
    expect(summarize(after)).toEqual(before);
  });

  it("leaves a window alone until all of it is past the retention window", async () => {
    const store = createMemoryMetricsStore();
    await store.addRollup(rollupOf(record({ receivedAtMs: 0 })));

    expect((await applyRetention(store, 13 * DAY_MS, policy)).chunksWritten).toBe(0);
    expect(await store.oldestRollupMs()).toBe(0);
  });

  it("keeps only the newest archive chunks", async () => {
    const store = createMemoryMetricsStore();
    for (const week of [0, 1, 2, 3]) {
      await store.addRollup(rollupOf(record({ receivedAtMs: week * 7 * DAY_MS })));
    }

    const result = await applyRetention(store, 40 * DAY_MS, policy);

    expect(result.chunksWritten).toBe(4);
    expect(result.chunksPruned).toBe(2);
    const kept = await store.chunks(0, 100 * DAY_MS);
    expect(kept.map((chunk) => chunk.startMs / DAY_MS)).toEqual([14, 21]);
  });

  it("is idempotent when run again", async () => {
    const store = createMemoryMetricsStore();
    await store.addRollup(rollupOf(record({ receivedAtMs: 0 })));
    await applyRetention(store, 15 * DAY_MS, policy);

    const again = await applyRetention(store, 15 * DAY_MS, policy);

    expect(again.chunksWritten).toBe(0);
    expect(summarize(await readRollups(store, 0, DAY_MS)).requests).toBe(1);
  });
});

describe("recorder", () => {
  it("records, keeps recent interactions newest first, and notifies listeners", async () => {
    const store = createMemoryMetricsStore();
    const recorder = createMetricsRecorder({ store });
    const seen: string[] = [];
    const unsubscribe = recorder.subscribe((r) => seen.push(r.requestId));

    recorder.record(record({ requestId: "first" }));
    recorder.record(record({ requestId: "second", outcome: "failed", errorCode: "EXPIRED" }));
    unsubscribe();
    recorder.record(record({ requestId: "third" }));
    await recorder.flush();

    expect(seen).toEqual(["first", "second"]);
    expect(recorder.recent(10).map((r) => r.requestId)).toEqual(["third", "second", "first"]);
    expect(recorder.recent(10, { outcome: "error" }).map((r) => r.requestId)).toEqual(["second"]);
    expect(recorder.find("second")?.errorCode).toBe("EXPIRED");
    expect(recorder.counters()).toMatchObject({ requests: 3, errors: 1, inputTokens: 30 });
    expect(summarize(await store.rollups(0, MINUTE_MS)).requests).toBe(3);
  });

  it("estimates cost from the price table only for a model that reported none", async () => {
    const recorder = createMetricsRecorder({
      store: createMemoryMetricsStore(),
      prices: () => ({ "llama3.2": { inputPerMillion: 1_000_000, outputPerMillion: 2_000_000 } }),
    });

    recorder.record(record({ requestId: "estimated" }));
    recorder.record(record({ requestId: "reported", costUsd: 0.5 }));

    expect(recorder.find("estimated")?.estimatedCostUsd).toBe(10 + 40);
    expect(recorder.find("reported")?.estimatedCostUsd).toBeUndefined();
    expect(recorder.counters()).toMatchObject({ costEstimatedUsd: 50, costReportedUsd: 0.5 });
  });

  it("keeps a bounded number of recent interactions", () => {
    const recorder = createMetricsRecorder({ store: createMemoryMetricsStore(), recentLimit: 2 });
    for (let i = 0; i < 5; i += 1) recorder.record(record());

    expect(recorder.recent(100)).toHaveLength(2);
  });

  it("survives a store that fails, and reports the failure", async () => {
    const errors: unknown[] = [];
    const store = createMemoryMetricsStore();
    store.addRollup = async () => {
      throw new Error("disk full");
    };
    const recorder = createMetricsRecorder({ store, onError: (error) => errors.push(error) });

    recorder.record(record());
    await recorder.flush();

    expect(errors).toHaveLength(1);
    expect(recorder.recent()).toHaveLength(1);
  });
});

describe("cost estimates", () => {
  it("charges thinking at the output price when the model has no reasoning price", () => {
    expect(
      estimateCost(
        { model: "m", inputTokens: 1_000_000, outputTokens: 0, reasoningTokens: 1_000_000 },
        { m: { inputPerMillion: 1, outputPerMillion: 4 } },
      ),
    ).toBe(5);
  });

  it("estimates nothing without a price or without counts", () => {
    expect(estimateCost({ model: "x", inputTokens: 5 }, {})).toBeUndefined();
    expect(
      estimateCost({ model: "m" }, { m: { inputPerMillion: 1, outputPerMillion: 1 } }),
    ).toBeUndefined();
  });
});

describe("alerts", () => {
  it("fires while a measure is over its threshold in the window", () => {
    const slow = [
      rollupOf(record({ receivedAtMs: 9 * MINUTE_MS, finishedAtMs: 9 * MINUTE_MS + 4_000 })),
    ];
    const rule = {
      id: "slow",
      name: "Slow",
      measure: "durationP95Ms" as const,
      filter: {},
      comparator: ">" as const,
      threshold: 2_000,
      windowMinutes: 5,
    };

    expect(evaluateAlert(rule, slow, 10 * MINUTE_MS).firing).toBe(true);
    expect(evaluateAlert(rule, slow, 20 * MINUTE_MS).firing).toBe(false);
  });
});

describe("prometheus", () => {
  it("renders counters and gauges in the text exposition format", () => {
    const recorder = createMetricsRecorder({ store: createMemoryMetricsStore() });
    recorder.record(record());
    recorder.record(record({ outcome: "failed", errorCode: "EXPIRED", refusal: "admission" }));

    const text = renderPrometheus("node-a", recorder.counters(), [
      { name: "mesh_in_flight", help: "Executions running.", value: 2 },
    ]);

    expect(text).toContain('mesh_requests_total{agent="node-a",outcome="ok"} 1');
    expect(text).toContain('mesh_requests_total{agent="node-a",outcome="EXPIRED"} 1');
    expect(text).toContain('mesh_refusals_total{agent="node-a",reason="admission"} 1');
    expect(text).toContain('mesh_tokens_total{agent="node-a",kind="input"} 20');
    expect(text).toContain('mesh_in_flight{agent="node-a"} 2');
    for (const line of text.trim().split("\n")) {
      expect(line).toMatch(/^(# (HELP|TYPE) \w+ .+|\w+(\{[^}]*\})? -?[\d.e+-]+)$/);
    }
  });

  it("escapes label values", () => {
    const text = renderPrometheus('a"b\\c', recorder0());

    expect(text).toContain('agent="a\\"b\\\\c"');
  });
});

function recorder0() {
  return createMetricsRecorder({ store: createMemoryMetricsStore() }).counters();
}
