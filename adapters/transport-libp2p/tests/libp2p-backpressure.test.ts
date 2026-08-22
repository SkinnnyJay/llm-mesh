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
  // Not a real signature: these cases exercise transport framing, not
  // admission. It must still be present — an unsigned envelope is not an
  // envelope, so the schema refuses it at parse.
  signature: "00".repeat(64),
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
        // The handler is a lazy generator: its body runs on the first pull, by
        // which point the signal may already have aborted. An aborted signal
        // never emits "abort", so without this check the backstop below is the
        // only thing that would ever resolve it.
        if (opts?.signal?.aborted === true) {
          resolve();
          return;
        }
        // Backstop so a missed abort fails the test rather than hanging it.
        // Cleared on the normal path, otherwise every occupied slot leaves a
        // 15s timer holding the event loop open long after the test is done.
        const backstop = setTimeout(resolve, 15_000);
        opts?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(backstop);
            resolve();
          },
          { once: true },
        );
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

describe("libp2p dial handle ownership", () => {
  // libp2p dedupes dials, so two handles to the same peer share one Connection.
  // A handle that closes the Connection tears down its sibling's live stream —
  // and node-core dials and closes per request, so that surfaces as a spurious
  // mid-stream EXECUTOR_UNAVAILABLE.
  it("keeps a sibling handle's stream alive when one handle closes", { timeout: 30_000 }, async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const server = track(createLibp2pPeerTransport());
    const { baseUrl } = await server.listen(async function* (envelope) {
      yield { requestId: envelope.requestId, sequence: 0, type: "accepted" as const };
      await held;
      yield { requestId: envelope.requestId, sequence: 1, type: "completed" as const };
    });

    const dialer = track(createLibp2pPeerTransport());
    const first = await dialer.dial(baseUrl);
    const second = await dialer.dial(baseUrl);

    const slow = second.execute(ENVELOPE)[Symbol.asyncIterator]();
    await expect(slow.next()).resolves.toMatchObject({
      value: { type: "accepted" },
    });

    await first.close();

    release?.();
    await expect(slow.next()).resolves.toMatchObject({
      value: { type: "completed" },
    });
    await second.close();
  });
});
