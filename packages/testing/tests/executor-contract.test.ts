import { asRequestId } from "@mesh/domain";
import { describe, expect, it } from "vitest";
import { collectEvents, describeExecutorContract } from "../src/executor-contract.js";
import { createFakeExecutor } from "../src/index.js";

describeExecutorContract("createFakeExecutor", () => createFakeExecutor());
describeExecutorContract("createFakeExecutor (reporting usage)", () =>
  createFakeExecutor({ usage: true }),
);

describe("collectEvents", () => {
  it("drains an executor stream into an array", async () => {
    const requestId = asRequestId("request_collect");

    await expect(
      collectEvents(createFakeExecutor(), { requestId, prompt: "PING!" }),
    ).resolves.toEqual([
      { requestId, sequence: 0, type: "accepted" },
      { requestId, sequence: 1, type: "token", text: "PONG!" },
      { requestId, sequence: 2, type: "completed" },
    ]);
  });
});

describe("fake executor usage", () => {
  it("reports deterministic counts before completing", async () => {
    const requestId = asRequestId("request_usage");

    const events = await collectEvents(createFakeExecutor({ usage: true, model: "fake-1" }), {
      requestId,
      prompt: "one two three",
    });

    expect(events.slice(-2)).toEqual([
      { requestId, sequence: 4, type: "usage", inputTokens: 3, outputTokens: 3, model: "fake-1" },
      { requestId, sequence: 5, type: "completed" },
    ]);
  });

  it("reports usage on the PING path too", async () => {
    const requestId = asRequestId("request_ping_usage");

    const events = await collectEvents(createFakeExecutor({ usage: true }), {
      requestId,
      prompt: "PING!",
    });

    expect(events.map((event) => [event.sequence, event.type])).toEqual([
      [0, "accepted"],
      [1, "token"],
      [2, "usage"],
      [3, "completed"],
    ]);
  });
});
