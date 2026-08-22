/**
 * M7c gate — Kademlia peer routing, and the bootstrap it depends on:
 *
 * D1: a node started with `--dht` resolves a worker's peer id into a dialable
 *     address it was never configured with, and real client work then flows to
 *     that address
 * D2: the same query finds nothing without a bootstrap peer — the DHT is not a
 *     way to discover a mesh you have no way into (ADR 0008)
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createLibp2pPeerTransport,
  type Libp2pPeerTransport,
} from "@mesh/transport-libp2p";
import { multiaddr } from "@multiformats/multiaddr";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../../apps/mesh-client/src/index.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const dialers: Libp2pPeerTransport[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
  while (dialers.length > 0) {
    await dialers.pop()!.close();
  }
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-m7c-${label}-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dir);
  return dir;
}

async function start(options: Parameters<typeof startNode>[0]): Promise<RunningNode> {
  const node = await startNode(options);
  running.push(node);
  return node;
}

/** A node on the DHT with a listener, started the way an operator starts one. */
async function startDhtNode(
  label: string,
  bootstrapPeers: string[] = [],
): Promise<RunningNode> {
  return start({
    port: 0,
    dataDir: await tempDir(label),
    transport: "libp2p",
    dht: true,
    bootstrapPeers,
    // The DHT dials peers nobody named, so these nodes are reachable by
    // strangers and must say what they accept before they will start.
    allowOpenRehydrate: true,
  });
}

/** A DHT-joined transport the test queries with, standing in for a peer. */
async function seeker(bootstrapPeers: string[]): Promise<Libp2pPeerTransport> {
  const transport = createLibp2pPeerTransport({ dht: true, bootstrapPeers });
  dialers.push(transport);
  await transport.listen(async function* () {});
  return transport;
}

function peerIdOf(address: string): string {
  const value = multiaddr(address)
    .getComponents()
    .find((component) => component.name === "p2p")?.value;
  if (value === undefined) throw new Error(`no peer id in ${address}`);
  return value;
}

/** Bounded so the retry budget stays well inside each test's timeout. */
const QUERY_TIMEOUT_MS = 2_000;
const FIND_ATTEMPTS = 5;

/** The routing table fills asynchronously after a bootstrap dial. */
async function findPeerEventually(
  transport: Libp2pPeerTransport,
  peerId: string,
): Promise<string | null> {
  for (let attempt = 0; attempt < FIND_ATTEMPTS; attempt++) {
    const found = await transport.findPeer!(peerId, {
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    });
    if (found !== null) return found;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

describe("M7c gate — Kad-DHT peer routing", () => {
  it("D1: routes to a worker nobody configured, then runs real work over it", { timeout: 30_000 }, async () => {
    // The operator's own bootstrap node. Nothing public, nothing hosted.
    const seed = await startDhtNode("seed");
    const worker = await startDhtNode("worker", [seed.libp2pUrl!]);

    const found = await findPeerEventually(
      await seeker([seed.libp2pUrl!]),
      peerIdOf(worker.libp2pUrl!),
    );
    expect(found).not.toBeNull();

    // The gateway is handed an address the DHT produced, not one an operator
    // typed, and it carries a real client turn to the worker.
    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      transport: "both",
      peers: [{ baseUrl: found! }],
    });

    await expect(
      chat({
        url: gateway.baseUrl,
        message: "hello over a routed peer",
        sessionId: "e2e-m7c-route",
      }),
    ).resolves.toBe("hello over a routed peer");
  });

  /**
   * D1 resolves the address and then hands it to a gateway. Here the gateway
   * is configured with the peer id itself — an identity, not a location — and
   * has to do the resolving, which is how a node is configured when nobody
   * knows where the worker will be.
   */
  it("D3: routes work to a peer configured by id alone", { timeout: 30_000 }, async () => {
    const seed = await startDhtNode("id-seed");
    const worker = await startDhtNode("id-worker", [seed.libp2pUrl!]);
    const workerPeerId = peerIdOf(worker.libp2pUrl!);

    const gateway = await start({
      port: 0,
      dataDir: await tempDir("id-gateway"),
      transport: "both",
      dht: true,
      bootstrapPeers: [seed.libp2pUrl!],
      peers: [{ baseUrl: `/p2p/${workerPeerId}` }],
      allowOpenRehydrate: true,
    });

    await expect(
      chat({
        url: gateway.baseUrl,
        message: "hello, whoever you are",
        sessionId: "e2e-m7c-by-id",
      }),
    ).resolves.toBe("hello, whoever you are");
  });

  it("D2: finds nothing with no bootstrap peer, however alive the worker is", { timeout: 30_000 }, async () => {
    const worker = await startDhtNode("lonely-worker");
    const alone = await seeker([]);

    await expect(
      alone.findPeer!(peerIdOf(worker.libp2pUrl!), {
        signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
      }),
    ).resolves.toBeNull();
  });
});
