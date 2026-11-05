import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalJson, ExecutionEventSchema } from "../../src/index.js";

/**
 * Locked execution-event shapes for a second language to check against
 * (invariant 10). Events are not signed, so this pins what they look like and
 * how they canonicalise, including every optional `usage` field (ADR 0026).
 */
const fixture = JSON.parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "events-v1.json"),
    "utf8",
  ),
) as { events: unknown[]; canonical: string[] };

describe("execution event goldens", () => {
  it("has one canonical string per event", () => {
    expect(fixture.canonical).toHaveLength(fixture.events.length);
  });

  it.each(fixture.events.map((event, index) => [index, event] as const))(
    "event %i parses and canonicalises exactly",
    (index, event) => {
      const parsed = ExecutionEventSchema.parse(event);

      expect(canonicalJson(parsed)).toBe(fixture.canonical[index]);
    },
  );

  it("refuses a usage field it does not know", () => {
    expect(
      ExecutionEventSchema.safeParse({
        requestId: "req_golden",
        sequence: 0,
        type: "usage",
        inputTokens: 1,
        outputTokens: 1,
        thoughts: "the model's reasoning text",
      }).success,
    ).toBe(false);
  });

  it.each([
    ["a negative token count", { reasoningTokens: -1 }],
    ["a fractional token count", { reasoningTokens: 1.5 }],
    ["a negative cost", { costUsd: -0.01 }],
    ["an infinite duration", { generateMs: Number.POSITIVE_INFINITY }],
    ["an empty model name", { model: "" }],
    ["an over-long model name", { model: "m".repeat(201) }],
  ])("refuses %s", (_label, extra) => {
    expect(
      ExecutionEventSchema.safeParse({
        requestId: "req_golden",
        sequence: 0,
        type: "usage",
        inputTokens: 1,
        outputTokens: 1,
        ...extra,
      }).success,
    ).toBe(false);
  });
});
