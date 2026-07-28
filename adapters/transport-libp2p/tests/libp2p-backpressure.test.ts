import type { Envelope } from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLibp2pPeerTransport,
  MAX_INBOUND_EXECUTE_STREAMS,
  type Libp2pPeerTransport,
} from "../src/index.js";

const ENVELOPE = {
  protocol: "mesh/1",
  messageId: "msg_bp",
  sender: "node_bp_test",
  senderPublicKey: "00".repeat(32),
  payloadType: "chat",
  issuedAtMs: 1_000,
  expiresAtMs: 61_000,
  nonce: "nonce_bp",
  sessionId: "session_bp",
  requestId: "req_bp",
  policyDigest: "digest",
  payload: { prompt: "hi" },
} as unknown as Envelope;

const open: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (open.length > 0) {
    await open.pop()!.close().catch(() => {});
  }
});

function track(transport: Libp2pPeerTransport): Libp2pPeerTransport {
  open.push(transport);
  return transport;
}

describe("libp2p execute backpressure", () => {
  it("exposes a finite inbound execute stream cap", () => {
    expect(MAX_INBOUND_EXECUTE_STREAMS).toBeGreaterThan(0);
    expect(MAX_INBOUND_EXECUTE_STREAMS).toBeLessThanOrEqual(64);
  });

  it("completes a large stream when the consumer reads slowly", { timeout: 30_000 }, async () => {
    const server = track(createLibp2pPeerTransport());
    const { baseUrl } = await server.listen(async function* () {
      for (let i = 0; i < 40; i++) {
        yield {
          requestId: "req_bp",
          sequence: i,
          type: "token",
          text: "t".repeat(8_192),
        };
      }
      yield { requestId: "req_bp", sequence: 40, type: "completed" };
    });

    const client = track(createLibp2pPeerTransport());
    const connection = await client.dial(baseUrl);
    let tokens = 0;
    let completed = false;
    for await (const event of connection.execute(ENVELOPE)) {
      if (event.type === "token") {
        tokens += 1;
        // Slow consumer: give the producer a chance to hit writableNeedsDrain.
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      if (event.type === "completed") completed = true;
    }
    await connection.close().catch(() => {});

    expect(tokens).toBe(40);
    expect(completed).toBe(true);
  });

  it("refuses excess concurrent execute streams beyond the inbound cap", { timeout: 30_000 }, async () => {
    const CAP = 2;
    const server = track(createLibp2pPeerTransport({ maxInboundExecuteStreams: CAP }));
    const { baseUrl } = await server.listen(async function* (_envelope, opts) {
      // Hold the stream open until aborted so slots stay occupied.
      await new Promise<void>((resolve) => {
        opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 15_000);
      });
      yield { requestId: "req_bp", sequence: 0, type: "completed" };
    });

    const client = track(createLibp2pPeerTransport());
    const connection = await client.dial(baseUrl);

    const attempts = CAP + 3;
    const results = await Promise.allSettled(
      Array.from({ length: attempts }, async (_, i) => {
        const events = [];
        for await (const event of connection.execute({
          ...ENVELOPE,
          requestId: `req_bp_${i}`,
          nonce: `nonce_bp_${i}`,
        } as Envelope)) {
          events.push(event);
        }
        return events;
      }),
    );
    await connection.close().catch(() => {});

    const failures = results.filter((result) => result.status === "rejected");
    // At least the excess streams beyond CAP should fail to open/complete.
    expect(failures.length).toBeGreaterThanOrEqual(1);
  });
});
