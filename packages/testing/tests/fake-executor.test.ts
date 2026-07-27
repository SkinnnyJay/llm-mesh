import { MeshErrorCode, asRequestId } from "@mesh/domain";
import { describe, expect, it } from "vitest";
import { createFakeExecutor } from "../src/index.js";

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) {
    values.push(value);
  }
  return values;
}

describe("createFakeExecutor", () => {
  it("emits accepted, one token per word, then completed", async () => {
    const executor = createFakeExecutor();
    const requestId = asRequestId("request_1");

    await expect(
      collect(
        executor.execute({
          requestId,
          prompt: "hello mesh world",
        }),
      ),
    ).resolves.toEqual([
      { requestId, sequence: 0, type: "accepted" },
      { requestId, sequence: 1, type: "token", text: "hello" },
      { requestId, sequence: 2, type: "token", text: " mesh" },
      { requestId, sequence: 3, type: "token", text: " world" },
      { requestId, sequence: 4, type: "completed" },
    ]);
  });

  it('maps PING! prompt to accepted, single PONG! token, then completed', async () => {
    const executor = createFakeExecutor();
    const requestId = asRequestId("request_ping");

    await expect(
      collect(
        executor.execute({
          requestId,
          prompt: "PING!",
        }),
      ),
    ).resolves.toEqual([
      { requestId, sequence: 0, type: "accepted" },
      { requestId, sequence: 1, type: "token", text: "PONG!" },
      { requestId, sequence: 2, type: "completed" },
    ]);
  });

  it("echoes only the prompt when the node supplies chat history", async () => {
    const executor = createFakeExecutor();
    const requestId = asRequestId("request_history");

    await expect(
      collect(
        executor.execute({
          requestId,
          prompt: "second turn",
          history: [
            { role: "user", text: "first turn" },
            { role: "assistant", text: "first turn" },
          ],
        }),
      ),
    ).resolves.toEqual([
      { requestId, sequence: 0, type: "accepted" },
      { requestId, sequence: 1, type: "token", text: "second" },
      { requestId, sequence: 2, type: "token", text: " turn" },
      { requestId, sequence: 3, type: "completed" },
    ]);
  });

  it("emits a cancelled failure when aborted mid-stream", async () => {
    const executor = createFakeExecutor();
    const requestId = asRequestId("request_2");
    const controller = new AbortController();
    const events = executor.execute({
      requestId,
      prompt: "alpha beta gamma",
      signal: controller.signal,
    });
    const observed: unknown[] = [];

    for await (const event of events) {
      observed.push(event);
      if (
        typeof event === "object" &&
        event !== null &&
        "type" in event &&
        event.type === "token"
      ) {
        controller.abort();
      }
    }

    expect(observed).toEqual([
      { requestId, sequence: 0, type: "accepted" },
      { requestId, sequence: 1, type: "token", text: "alpha" },
      {
        requestId,
        sequence: 2,
        type: "failed",
        error: {
          code: MeshErrorCode.Cancelled,
          message: "execution cancelled",
        },
      },
    ]);
  });
});
