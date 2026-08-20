import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { RELAY_V2_HOP_CODEC } from "@libp2p/circuit-relay-v2";
import { tcp } from "@libp2p/tcp";
import type { Envelope } from "@mesh/protocol";
import { multiaddr } from "@multiformats/multiaddr";
import { createLibp2p } from "libp2p";
import { afterEach, describe, expect, it } from "vitest";
import { createLibp2pPeerTransport, type Libp2pPeerTransport } from "../src/index.js";

/**
 * Schema-valid and nothing more: the handlers below are stubs, so what is
 * under test is whether the stream survives the relay, not admission.
 */
const ENVELOPE = {
  protocol: "mesh/1",
  messageId: "msg_relay",
  sender: "node_relay_test",
  senderPublicKey: "00".repeat(32),
  payloadType: "chat",
  issuedAtMs: 1_000,
  expiresAtMs: 61_000,
  nonce: "nonce_relay",
  sessionId: "session_relay",
  requestId: "req_relay",
  policyDigest: "digest",
  payload: { prompt: "hi" },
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

/**
 * True when the node answers the relay hop protocol, i.e. it will accept
 * reservations from NAT'd peers.
 */
async function offersRelayHop(address: string): Promise<boolean> {
  const dialer = await createLibp2p({
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
  });
  try {
    const connection = await dialer.dial(multiaddr(address));
    const stream = await connection.newStream(RELAY_V2_HOP_CODEC);
    await stream.close();
    return true;
  } catch {
    return false;
  } finally {
    await dialer.stop();
  }
}

describe("circuit relay v2", () => {
  it("does not relay for other nodes by default", async () => {
    const transport = track(createLibp2pPeerTransport());
    const { baseUrl } = await transport.listen(async function* () {});

    await expect(offersRelayHop(baseUrl)).resolves.toBe(false);
  });

  it("accepts reservations once relayServer is enabled", async () => {
    const transport = track(createLibp2pPeerTransport({ relayServer: true }));
    const { baseUrl } = await transport.listen(async function* () {});

    await expect(offersRelayHop(baseUrl)).resolves.toBe(true);
  });

  it("listens on a /p2p-circuit address through a relay when relay is enabled", async () => {
    const relay = track(createLibp2pPeerTransport({ relayServer: true }));
    const { baseUrl: relayAddress } = await relay.listen(async function* () {});

    const behindNat = track(
      createLibp2pPeerTransport({
        relay: true,
        listenAddress: `${relayAddress}/p2p-circuit`,
      }),
    );
    const { baseUrl } = await behindNat.listen(async function* () {});

    expect(baseUrl).toContain("/p2p-circuit");
  });

  it("keeps its direct address and adds a relayed one with relayPeers", async () => {
    const relay = track(createLibp2pPeerTransport({ relayServer: true }));
    const { baseUrl: relayAddress } = await relay.listen(async function* () {});

    const worker = track(
      createLibp2pPeerTransport({ relay: true, relayPeers: [relayAddress] }),
    );
    const { baseUrl } = await worker.listen(async function* () {});

    // Reserving a slot is additive: the node is still reachable where it binds.
    expect(baseUrl).toMatch(/^\/ip4\/127\.0\.0\.1\/tcp\/\d+\/p2p\//);
    expect(worker.multiaddrs()).toContainEqual(
      expect.stringContaining(`${relayAddress}/p2p-circuit/`),
    );
  });

  /**
   * A relayed connection is limited, and libp2p refuses to run a protocol over
   * a limited connection unless that protocol opts in on both ends. Without
   * the opt-in the dial still succeeds and only the stream fails, so this is
   * the assertion that tells the two apart.
   */
  it("runs the execute protocol over the relayed address, not just the dial", async () => {
    const relay = track(createLibp2pPeerTransport({ relayServer: true }));
    const { baseUrl: relayAddress } = await relay.listen(async function* () {});

    const worker = track(
      createLibp2pPeerTransport({ relay: true, relayPeers: [relayAddress] }),
    );
    await worker.listen(async function* () {
      yield { requestId: "req_relay", sequence: 0, type: "token", text: "through the relay" };
      yield { requestId: "req_relay", sequence: 1, type: "completed" };
    });
    const relayed = worker
      .multiaddrs()
      .find((address) => address.includes("/p2p-circuit"))!;

    // This dialer is never told where the worker binds, only where to relay to.
    const dialer = track(createLibp2pPeerTransport({ relay: true }));
    const connection = await dialer.dial(relayed);

    const events = [];
    for await (const event of connection.execute(ENVELOPE)) events.push(event);
    await connection.close();

    expect(events).toEqual([
      { requestId: "req_relay", sequence: 0, type: "token", text: "through the relay" },
      { requestId: "req_relay", sequence: 1, type: "completed" },
    ]);
  });

  it("resets an over-limit relayed stream instead of truncating the answer", { timeout: 30_000 }, async () => {
    // Tiny data budget so a multi-chunk echo cannot finish under the hop cap.
    const DATA_LIMIT = 2_048;
    const relay = track(
      createLibp2pPeerTransport({
        relayServer: true,
        relayDataLimitBytes: DATA_LIMIT,
      }),
    );
    const { baseUrl: relayAddress } = await relay.listen(async function* () {});

    const worker = track(
      createLibp2pPeerTransport({ relay: true, relayPeers: [relayAddress] }),
    );
    const chunk = "x".repeat(1_024);
    await worker.listen(async function* () {
      for (let i = 0; i < 8; i++) {
        yield { requestId: "req_relay", sequence: i, type: "token", text: chunk };
      }
      yield { requestId: "req_relay", sequence: 8, type: "completed" };
    });
    const relayed = worker
      .multiaddrs()
      .find((address) => address.includes("/p2p-circuit"))!;

    const dialer = track(createLibp2pPeerTransport({ relay: true }));
    const connection = await dialer.dial(relayed);

    const events = [];
    let failed = false;
    try {
      for await (const event of connection.execute(ENVELOPE)) events.push(event);
    } catch {
      failed = true;
    }
    await connection.close().catch(() => {});

    const completed = events.some((event) => event.type === "completed");
    expect(completed).toBe(false);
    expect(failed || events.length < 8).toBe(true);
    const bytes = events
      .filter((event): event is Extract<typeof event, { type: "token" }> => event.type === "token")
      .reduce((sum, event) => sum + event.text.length, 0);
    // Must not deliver the full 8 KiB payload under a 2 KiB hop budget.
    expect(bytes).toBeLessThan(8 * 1_024);
  });

  it("allows a custom data limit that fits the payload", { timeout: 30_000 }, async () => {
    const relay = track(
      createLibp2pPeerTransport({
        relayServer: true,
        relayDataLimitBytes: 256 * 1024,
      }),
    );
    const { baseUrl: relayAddress } = await relay.listen(async function* () {});

    const worker = track(
      createLibp2pPeerTransport({ relay: true, relayPeers: [relayAddress] }),
    );
    const text = "y".repeat(4_096);
    await worker.listen(async function* () {
      yield { requestId: "req_relay", sequence: 0, type: "token", text };
      yield { requestId: "req_relay", sequence: 1, type: "completed" };
    });
    const relayed = worker
      .multiaddrs()
      .find((address) => address.includes("/p2p-circuit"))!;

    const dialer = track(createLibp2pPeerTransport({ relay: true }));
    const connection = await dialer.dial(relayed);
    const events = [];
    for await (const event of connection.execute(ENVELOPE)) events.push(event);
    await connection.close().catch(() => {});

    expect(events).toEqual([
      { requestId: "req_relay", sequence: 0, type: "token", text },
      { requestId: "req_relay", sequence: 1, type: "completed" },
    ]);
  });

  it("refuses relayPeers without the circuit transport, rather than silently not reserving", async () => {
    const transport = track(createLibp2pPeerTransport({ relayPeers: ["/ip4/127.0.0.1/tcp/1"] }));

    await expect(transport.listen(async function* () {})).rejects.toThrow(/relay: true/);
  });

  it("keeps its direct listener when the relay peer is down", { timeout: 20_000 }, async () => {
    const deadRelay =
      "/ip4/127.0.0.1/tcp/1/p2p/12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg";
    const worker = track(
      createLibp2pPeerTransport({ relay: true, relayPeers: [deadRelay] }),
    );
    const { baseUrl } = await worker.listen(async function* () {});

    expect(baseUrl).toMatch(/^\/ip4\/127\.0\.0\.1\/tcp\/\d+\/p2p\//);
    expect(worker.multiaddrs().some((address) => address.includes("/p2p-circuit"))).toBe(
      false,
    );
  });
});
