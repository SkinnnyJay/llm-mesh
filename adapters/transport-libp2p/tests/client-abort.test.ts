import { asRequestId, asNodeId, asSessionId } from "@mesh/domain";
import type { Envelope } from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import { streamExecute } from "../src/client.js";

/**
 * A caller can cancel while the dial is still in flight, so `streamExecute`
 * routinely starts with a signal that is already aborted. An aborted signal
 * never emits "abort", so a listener alone would never hear it — the explicit
 * pre-check is what turns that into a reset stream instead of a read loop
 * parked on a peer nobody is listening to.
 *
 * The pending stream is a parameter, which makes both orderings addressable
 * without a real libp2p node.
 */


const envelope = {
  requestId: asRequestId("req-abort"),
  sessionId: asSessionId("sess-abort"),
  sender: asNodeId("node-abort"),
  prompt: "hi",
} as unknown as Envelope;

function fakeStream() {
  const aborts: Error[] = [];
  const stream = {
    status: "open" as string,
    writableNeedsDrain: false,
    send: () => true,
    onDrain: async () => {},
    close: async () => {},
    abort: (error: Error) => {
      aborts.push(error);
      // A real stream leaves "open" once aborted, which is what stops the
      // cleanup in `finally` from aborting a second time.
      stream.status = "aborted";
    },
    // Never yields and never ends: if the abort is not heard, the read loop
    // parks here forever, which is the failure being guarded.
    [Symbol.asyncIterator]: async function* () {
      await new Promise<never>(() => {});
    },
  };
  return { aborts, stream };
}

async function drain(events: AsyncIterable<unknown>): Promise<number> {
  let count = 0;
  for await (const _event of events) count += 1;
  return count;
}

describe("streamExecute — cancellation before the first read", () => {
  it("aborts the stream when the signal fires while the dial is pending", async () => {
    const controller = new AbortController();
    const { stream, aborts } = fakeStream();

    // Resolves only after the caller has cancelled: exactly the window.
    const pending = Promise.resolve().then(() => {
      controller.abort();
      return stream as never;
    });

    const count = await drain(
      streamExecute(pending, envelope, { signal: controller.signal }),
    );

    expect(count).toBe(0);
    expect(aborts).toHaveLength(1);
  }, 5_000);

  it("aborts the stream for a signal that was already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { stream, aborts } = fakeStream();

    const count = await drain(
      streamExecute(Promise.resolve(stream as never), envelope, { signal: controller.signal }),
    );

    expect(count).toBe(0);
    expect(aborts).toHaveLength(1);
  }, 5_000);

  it("removes its listener so a reused signal does not accumulate them", async () => {
    const controller = new AbortController();
    const { stream } = fakeStream();
    let listeners = 0;
    const signal = new Proxy(controller.signal, {
      get(target, key: string | symbol) {
        if (key === "addEventListener") return () => { listeners += 1; };
        if (key === "removeEventListener") return () => { listeners -= 1; };
        if (key === "aborted") return true;
        return Reflect.get(target, key);
      },
    });

    await drain(streamExecute(Promise.resolve(stream as never), envelope, { signal }));

    expect(listeners).toBe(0);
  }, 5_000);
});
