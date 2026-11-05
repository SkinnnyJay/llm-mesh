import {
  emptyMeasures,
  MINUTE_MS,
  type MetricsStore,
  type RollupRow,
} from "@mesh/metrics";
import { describe, expect, it } from "vitest";

function row(bucketMs: number, overrides: Partial<RollupRow> = {}): RollupRow {
  const measures = emptyMeasures();
  measures.count = 1;
  measures.inputTokens = 10;
  measures.outputTokens = 5;
  measures.durationSumMs = 200;
  measures.durationHistogram[1] = 1;
  return {
    ...measures,
    bucketMs,
    widthMs: MINUTE_MS,
    dims: {
      model: "m",
      sender: "s",
      executor: "fake",
      outcome: "ok",
      refusal: "",
      mode: "local",
      peer: "",
    },
    ...overrides,
  };
}

/**
 * Behaviour every {@link MetricsStore} must share. The admin console reads
 * whichever store a node runs, so a store that merged differently, or returned
 * a different window, would chart different numbers for the same traffic.
 */
export function describeMetricsStoreContract(
  name: string,
  factory: () => MetricsStore | Promise<MetricsStore>,
): void {
  describe(`MetricsStore contract: ${name}`, () => {
    it("merges rows with the same bucket and dimensions", async () => {
      const store = await factory();
      await store.addRollup(row(0));
      await store.addRollup(row(0));

      const rows = await store.rollups(0, MINUTE_MS);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ count: 2, inputTokens: 20, durationSumMs: 400 });
      expect(rows[0]!.durationHistogram[1]).toBe(2);
    });

    it("keeps rows with different dimensions apart", async () => {
      const store = await factory();
      await store.addRollup(row(0));
      await store.addRollup(row(0, { dims: { ...row(0).dims, sender: "other" } }));
      await store.addRollup(row(0, { dims: { ...row(0).dims, mode: "forwarded", peer: "http://peer:8787" } }));

      const rows = await store.rollups(0, MINUTE_MS);
      expect(rows).toHaveLength(3);
      expect(rows.map((r) => r.dims.peer).sort()).toEqual(["", "", "http://peer:8787"]);
    });

    it("returns rows in [from, to), oldest first", async () => {
      const store = await factory();
      for (const minute of [3, 1, 2, 0]) await store.addRollup(row(minute * MINUTE_MS));

      const rows = await store.rollups(MINUTE_MS, 3 * MINUTE_MS);

      expect(rows.map((r) => r.bucketMs)).toEqual([MINUTE_MS, 2 * MINUTE_MS]);
    });

    it("does not let a caller change stored rows through what it returned", async () => {
      const store = await factory();
      await store.addRollup(row(0));
      const [first] = await store.rollups(0, MINUTE_MS);
      first!.count = 999;
      first!.durationHistogram[1] = 999;

      const [again] = await store.rollups(0, MINUTE_MS);

      expect(again).toMatchObject({ count: 1 });
      expect(again!.durationHistogram[1]).toBe(1);
    });

    it("deletes rows before a time and reports the oldest that remain", async () => {
      const store = await factory();
      for (const minute of [0, 1, 2]) await store.addRollup(row(minute * MINUTE_MS));

      expect(await store.deleteRollupsBefore(2 * MINUTE_MS)).toBe(2);
      expect(await store.oldestRollupMs()).toBe(2 * MINUTE_MS);
      await store.deleteRollupsBefore(10 * MINUTE_MS);
      expect(await store.oldestRollupMs()).toBeNull();
    });

    it("stores chunks, returns the ones that overlap, and prunes the oldest", async () => {
      const store = await factory();
      for (const start of [0, 100, 200]) {
        await store.putChunk({ startMs: start, endMs: start + 100, data: Uint8Array.of(start / 100) });
      }

      const overlapping = await store.chunks(150, 250);
      expect(overlapping.map((chunk) => chunk.startMs)).toEqual([100, 200]);
      expect([...overlapping[0]!.data]).toEqual([1]);

      expect(await store.pruneChunks(1)).toBe(2);
      expect((await store.chunks(0, 1_000)).map((chunk) => chunk.startMs)).toEqual([200]);
    });

    it("replaces a chunk written again for the same window", async () => {
      const store = await factory();
      await store.putChunk({ startMs: 0, endMs: 100, data: Uint8Array.of(1) });
      await store.putChunk({ startMs: 0, endMs: 100, data: Uint8Array.of(2) });

      const chunks = await store.chunks(0, 100);

      expect(chunks).toHaveLength(1);
      expect([...chunks[0]!.data]).toEqual([2]);
    });

    it("round-trips documents, and answers null for one never written", async () => {
      const store = await factory();
      await store.putDocument("prices", { m: { inputPerMillion: 1, outputPerMillion: 2 } });
      await store.putDocument("prices", { m: { inputPerMillion: 3, outputPerMillion: 4 } });

      expect(await store.getDocument("prices")).toEqual({
        m: { inputPerMillion: 3, outputPerMillion: 4 },
      });
      expect(await store.getDocument("missing")).toBeNull();
    });

    it("keeps an audit log, newest first", async () => {
      const store = await factory();
      await store.appendAudit({ atMs: 1, actor: "admin", action: "a", target: "t" });
      await store.appendAudit({
        atMs: 2,
        actor: "admin",
        action: "b",
        target: "t",
        before: { x: 1 },
        after: { x: 2 },
      });

      const entries = await store.audit(10);

      expect(entries.map((entry) => entry.action)).toEqual(["b", "a"]);
      expect(entries[0]).toMatchObject({ before: { x: 1 }, after: { x: 2 } });
      expect(await store.audit(1)).toHaveLength(1);
    });
  });
}
