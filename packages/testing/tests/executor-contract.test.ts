import { asRequestId } from "@mesh/domain";
import { describe, expect, it } from "vitest";
import { collectEvents, describeExecutorContract } from "../src/executor-contract.js";
import { createFakeExecutor } from "../src/index.js";

describeExecutorContract("createFakeExecutor", () => createFakeExecutor());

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
