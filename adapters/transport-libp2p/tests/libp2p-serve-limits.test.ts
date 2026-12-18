import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { tcp } from "@libp2p/tcp";
import { defined, MeshErrorCode } from "@mesh/domain";
import { type Envelope, PeerRefusedError } from "@mesh/protocol";
import { multiaddr } from "@multiformats/multiaddr";
import { createLibp2p } from "libp2p";
import { afterEach, describe, expect, it } from "vitest";
import { createLibp2pPeerTransport, type Libp2pPeerTransport } from "../src/index.js";

const ENVELOPE = {
  protocol: "mesh/1",
  messageId: "msg_limits",
  sender: "node_limits_test",
  senderPublicKey: "00".repeat(32),
  payloadType: "chat",
  issuedAtMs: 1_000,
  expiresAtMs: 61_000,
  nonce: "nonce_limits",
  sessionId: "session_limits",
  requestId: "req_limits",
  policyDigest: "digest",
  payload: { prompt: "hi" },
  signature: "00".repeat(64),
} as unknown as Envelope;

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length > 0) {
    await defined(open.pop())
      .close()
      .catch(() => {});
  }
});

function track(transport: Libp2pPeerTransport): Libp2pPeerTransport {
  open.push(transport);
  return transport;
}

describe("libp2p execute limits", () => {
  it("cancels an execution that outlives the deadline", { timeout: 30_000 }, async () => {
    const DEADLINE_MS = 200;
    let abortedAfterMs: number | undefined;
    const server = track(createLibp2pPeerTransport({ executionTimeoutMs: DEADLINE_MS }));
    const { baseUrl } = await server.listen(async function* (envelope, options) {
      const startedAt = Date.now();
      yield { requestId: envelope.requestId, sequence: 0, type: "accepted" as const };
      await new Promise<void>((resolve) => {
        options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      abortedAfterMs = Date.now() - startedAt;
    });

    const client = track(createLibp2pPeerTransport());
    const connection = await client.dial(baseUrl);
    const events: string[] = [];
    try {
      for await (const event of connection.execute(ENVELOPE)) events.push(event.type);
    } catch {
      // the reset stream is how the client learns the deadline passed
    }
    await connection.close().catch(() => {});

    expect(events).toEqual(["accepted"]);
    expect(abortedAfterMs).toBeGreaterThanOrEqual(DEADLINE_MS * 0.75);
  });

  it("resets a stream that never sends its request line", { timeout: 30_000 }, async () => {
    const server = track(createLibp2pPeerTransport({ requestReadTimeoutMs: 200 }));
    const { baseUrl } = await server.listen(async function* () {});

    const dialer = await createLibp2p({
      transports: [tcp()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
    });
    try {
      const connection = await dialer.dial(multiaddr(baseUrl));
      const stream = await connection.newStream("/mesh/1/execute");
      await new Promise<void>((resolve) => {
        if (stream.status !== "open") resolve();
        stream.addEventListener("close", () => resolve(), { once: true });
      });
      expect(stream.status).not.toBe("open");
    } finally {
      await dialer.stop();
    }
  });

  it("caps executions node-wide, not per connection", { timeout: 30_000 }, async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = track(createLibp2pPeerTransport({ maxConcurrentExecutions: 1 }));
    const { baseUrl } = await server.listen(async function* (envelope) {
      yield { requestId: envelope.requestId, sequence: 0, type: "accepted" as const };
      await held;
      yield { requestId: envelope.requestId, sequence: 1, type: "completed" as const };
    });

    const first = track(createLibp2pPeerTransport());
    const firstConnection = await first.dial(baseUrl);
    const firstEvents = firstConnection.execute(ENVELOPE)[Symbol.asyncIterator]();
    await firstEvents.next();

    const second = track(createLibp2pPeerTransport());
    const secondConnection = await second.dial(baseUrl);
    const refused = secondConnection.execute({
      ...ENVELOPE,
      requestId: "req_limits_2",
    } as Envelope);
    const outcome = await refused[Symbol.asyncIterator]()
      .next()
      .catch((error: unknown) => error);
    release?.();
    await firstEvents.return?.();
    await firstConnection.close().catch(() => {});
    await secondConnection.close().catch(() => {});

    expect(outcome).toBeInstanceOf(PeerRefusedError);
    expect((outcome as PeerRefusedError).error.code).toBe(MeshErrorCode.ResourceExceeded);
  });
});
