import { createIdentityFromSeed } from "@mesh/identity";
import type { NodeCapabilities } from "@mesh/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLibp2pPeerTransport,
  type CapabilityRecord,
  type Libp2pPeerTransport,
} from "../src/index.js";

const SEED_A = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const SEED_B = Uint8Array.from({ length: 32 }, (_, i) => i + 51);

const open: Libp2pPeerTransport[] = [];

afterEach(async () => {
  while (open.length > 0) {
    await open.pop()!.close();
  }
});

interface GossipNode {
  address: string;
  nodeId: string;
  transport: Libp2pPeerTransport;
}

async function startGossipNode(
  seed: Uint8Array,
  executors: NodeCapabilities["executors"],
): Promise<GossipNode> {
  const identity = await createIdentityFromSeed(seed);
  const nodeId = await identity.getNodeId();
  const transport = createLibp2pPeerTransport({
    gossip: true,
    identity,
    seed,
    getCapabilities: () => ({ protocol: "mesh/1", nodeId, executors, trustProfile: "owned" }),
  });
  open.push(transport);
  const { baseUrl } = await transport.listen(async function* () {});
  return { address: baseUrl, nodeId, transport };
}

describe("live two-node gossip over a real gossipsub mesh", () => {
  it(
    "B receives A's verified capability record after dialling A",
    async () => {
      const a = await startGossipNode(SEED_A, ["fake"]);
      const b = await startGossipNode(SEED_B, ["ollama"]);

      const fromA = new Promise<CapabilityRecord>((resolve) => {
        b.transport.subscribeCapabilities!((record) => {
          if (record.nodeId === a.nodeId) resolve(record);
        });
      });

      // A publishes when it sees a peer subscribe to the capabilities topic,
      // which gossipsub reports once the connection carries the subscription.
      await b.transport.dial(a.address);

      const record = await fromA;
      expect(record.executors).toEqual(["fake"]);
      expect(record.trustProfile).toBe("owned");
      expect(record.expiresAtMs).toBeGreaterThan(Date.now());
    },
    5_000,
  );
});
