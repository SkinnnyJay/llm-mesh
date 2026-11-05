/**
 * Ollama's final chunk carries its own accounting. The executor reports it as
 * a `usage` event, and reports only what Ollama said (ADR 0026): a missing
 * figure stays missing rather than becoming a zero someone would chart.
 */
import { asRequestId } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/node-core";
import { describe, expect, it } from "vitest";
import { createOllamaExecutor } from "../src/index.js";

function ndjson(lines: readonly object[]): Response {
  return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  });
}

async function run(lines: readonly object[]): Promise<ExecutionEvent[]> {
  const executor = createOllamaExecutor({ fetch: async () => ndjson(lines) });
  const events: ExecutionEvent[] = [];
  for await (const event of executor.execute({
    requestId: asRequestId("req_usage"),
    prompt: "hi",
  })) {
    events.push(event);
  }
  return events;
}

const token = (content: string) => ({ message: { role: "assistant", content }, done: false });

describe("ollama usage", () => {
  it("reports the final chunk's counts, model and durations", async () => {
    const events = await run([
      token("Hel"),
      token("lo"),
      {
        model: "llama3.2:3b",
        message: { role: "assistant", content: "" },
        done: true,
        prompt_eval_count: 26,
        eval_count: 2,
        load_duration: 812_500_000,
        prompt_eval_duration: 40_250_000,
        eval_duration: 1_203_000_000,
        total_duration: 2_100_000_000,
      },
    ]);

    expect(events.map((event) => event.type)).toEqual([
      "accepted",
      "token",
      "token",
      "usage",
      "completed",
    ]);
    expect(events[3]).toEqual({
      requestId: "req_usage",
      sequence: 3,
      type: "usage",
      inputTokens: 26,
      outputTokens: 2,
      model: "llama3.2:3b",
      loadMs: 812.5,
      promptMs: 40.25,
      generateMs: 1203,
    });
  });

  it("leaves out what Ollama did not report", async () => {
    const events = await run([token("x"), { done: true, eval_count: 1 }]);

    expect(events.find((event) => event.type === "usage")).toEqual({
      requestId: "req_usage",
      sequence: 2,
      type: "usage",
      inputTokens: 0,
      outputTokens: 1,
    });
  });

  it("sends no usage event when the final chunk counts nothing", async () => {
    const events = await run([token("x"), { done: true }]);

    expect(events.map((event) => event.type)).toEqual(["accepted", "token", "completed"]);
  });

  it("ignores nonsense counts and durations rather than passing them on", async () => {
    const events = await run([
      token("x"),
      {
        done: true,
        prompt_eval_count: -4,
        eval_count: 3,
        eval_duration: "fast",
        load_duration: Number.NaN,
        model: "",
      },
    ]);

    expect(events.find((event) => event.type === "usage")).toEqual({
      requestId: "req_usage",
      sequence: 2,
      type: "usage",
      inputTokens: 0,
      outputTokens: 3,
    });
  });
});
