import { asNodeId, asRequestId, asSessionId } from "@mesh/domain";
import type { Envelope } from "@mesh/protocol";
import { describe, expect, it } from "vitest";
import { createHttpPeerTransport } from "../src/index.js";

const envelope = {
  protocol: "mesh/1",
  requestId: asRequestId("req-seam"),
  sessionId: asSessionId("sess-seam"),
  sender: asNodeId("node_seam"),
} as unknown as Envelope;

function sseResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const event = JSON.stringify({
        requestId: "req-seam",
        sequence: 0,
        type: "completed",
      });
      controller.enqueue(new TextEncoder().encode(`id: 0\ndata: ${event}\n\n`));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("http transport dispatch seam", () => {
  it("routes the execute stream through an injected fetch", async () => {
    const seen: string[] = [];
    const transport = createHttpPeerTransport({
      fetch: (input) => {
        seen.push(String(input));
        return Promise.resolve(sseResponse());
      },
    });

    const connection = await transport.dial("http://peer.test");
    const events = [];
    for await (const event of connection.execute(envelope)) events.push(event);
    await connection.close();

    expect(seen).toEqual(["http://peer.test/v1/execute"]);
    expect(events.at(-1)).toMatchObject({ type: "completed" });
  });

  it("falls back to the global fetch when none is supplied", async () => {
    const transport = createHttpPeerTransport();
    const connection = await transport.dial("http://127.0.0.1:1");

    await expect(async () => {
      for await (const _event of connection.execute(envelope)) {
      }
    }).rejects.toThrow();
    await connection.close();
  });
});
