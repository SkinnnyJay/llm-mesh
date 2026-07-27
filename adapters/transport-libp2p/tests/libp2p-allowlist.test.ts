import type { NodeCapabilities } from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  allowedPeerId,
  createLibp2pPeerTransport,
  fetchCapabilitiesLibp2p,
  peerIdFromSeed,
  type Libp2pPeerTransport,
} from "../src/index.js";

const GATEWAY_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const WORKER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 61);
const STRANGER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 121);

const CAPABILITIES: NodeCapabilities = {
  protocol: "mesh/1",
  nodeId: "node_allowlist",
  executors: ["fake"],
  trustProfile: "owned",
};

const open: Libp2pPeerTransport[] = [];

afterEach(async () => {
  while (open.length > 0) {
    await open.pop()!.close();
  }
});

function track(transport: Libp2pPeerTransport): Libp2pPeerTransport {
  open.push(transport);
  return transport;
}

/** A listening worker; `allowedPeers` gates who may reach it. */
async function listeningWorker(allowedPeers?: string[]): Promise<string> {
  const worker = track(
    createLibp2pPeerTransport({
      seed: WORKER_SEED,
      getCapabilities: () => CAPABILITIES,
      ...(allowedPeers === undefined ? {} : { allowedPeers }),
    }),
  );
  const { baseUrl } = await worker.listen(async function* () {});
  return baseUrl;
}

describe("peer allowlist (connection gating)", () => {
  it("refuses to dial a peer outside the allowlist", async () => {
    const address = await listeningWorker();
    const gateway = track(
      createLibp2pPeerTransport({
        seed: GATEWAY_SEED,
        allowedPeers: [await peerIdFromSeed(STRANGER_SEED)],
      }),
    );

    await expect(gateway.dial(address)).rejects.toThrow();
  });

  it("refuses to serve a peer outside the allowlist", async () => {
    const address = await listeningWorker([await peerIdFromSeed(STRANGER_SEED)]);
    const gateway = track(createLibp2pPeerTransport({ seed: GATEWAY_SEED }));

    await expect(fetchCapabilitiesLibp2p(gateway, address)).rejects.toThrow();
  });

  it("still serves a peer that is on both allowlists", async () => {
    const address = await listeningWorker([await peerIdFromSeed(GATEWAY_SEED)]);
    const gateway = track(
      createLibp2pPeerTransport({
        seed: GATEWAY_SEED,
        // Operators paste the same multiaddr they pass as --peer.
        allowedPeers: [address],
      }),
    );

    await expect(fetchCapabilitiesLibp2p(gateway, address)).resolves.toEqual(
      CAPABILITIES,
    );
  });

  it("rejects an entry that names no peer", () => {
    expect(() => allowedPeerId("/ip4/127.0.0.1/tcp/4001")).toThrow(/peer id/);
    expect(() => allowedPeerId("not-a-peer")).toThrow(/peer id/);
  });
});
