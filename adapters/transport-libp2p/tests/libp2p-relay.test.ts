import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { RELAY_V2_HOP_CODEC } from "@libp2p/circuit-relay-v2";
import { tcp } from "@libp2p/tcp";
import { multiaddr } from "@multiformats/multiaddr";
import { createLibp2p } from "libp2p";
import { afterEach, describe, expect, it } from "vitest";
import { createLibp2pPeerTransport, type Libp2pPeerTransport } from "../src/index.js";

const open: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (open.length > 0) {
    await open.pop()!.close();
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
});
