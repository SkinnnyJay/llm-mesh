import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLibp2pPeerTransport, type Libp2pPeerTransport } from "@mesh/transport-libp2p";
import { multiaddr } from "@multiformats/multiaddr";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../../apps/mesh-client/src/index.js";
import { type RunningNode, startNode } from "../../apps/mesh-node/src/start.js";
import { defined } from "../support/defined.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];
const dialers: Libp2pPeerTransport[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await defined(running.pop()).stop();
  }
  while (dialers.length > 0) {
    await defined(dialers.pop()).close();
  }
  while (dataDirs.length > 0) {
    await rm(defined(dataDirs.pop()), { recursive: true, force: true });
  }
});

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-${label}-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dir);
  return dir;
}

async function start(options: Parameters<typeof startNode>[0]): Promise<RunningNode> {
  const node = await startNode(options);
  running.push(node);
  return node;
}

async function startDhtNode(label: string, bootstrapPeers: string[] = []): Promise<RunningNode> {
  return start({
    port: 0,
    dataDir: await tempDir(label),
    transport: "libp2p",
    dht: true,
    bootstrapPeers,
    allowOpenRehydrate: true,
  });
}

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

const QUERY_TIMEOUT_MS = 2_000;
const FIND_ATTEMPTS = 5;

async function findPeerEventually(
  transport: Libp2pPeerTransport,
  peerId: string,
): Promise<string | null> {
  for (let attempt = 0; attempt < FIND_ATTEMPTS; attempt++) {
    const found = await defined(transport.findPeer)(peerId, {
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    });
    if (found !== null) return found;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

describe("Kad-DHT peer routing", () => {
  it("routes to a worker nobody configured, then runs real work over it", {
    timeout: 30_000,
  }, async () => {
    const seed = await startDhtNode("seed");
    const worker = await startDhtNode("worker", [defined(seed.libp2pUrl)]);

    const found = await findPeerEventually(
      await seeker([defined(seed.libp2pUrl)]),
      peerIdOf(defined(worker.libp2pUrl)),
    );
    expect(found).not.toBeNull();

    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      transport: "both",
      peers: [{ baseUrl: defined(found) }],
    });

    await expect(
      chat({
        url: gateway.baseUrl,
        message: "hello over a routed peer",
        sessionId: "e2e-route",
      }),
    ).resolves.toBe("hello over a routed peer");
  });

  it("routes work to a peer configured by id alone", { timeout: 30_000 }, async () => {
    const seed = await startDhtNode("id-seed");
    const worker = await startDhtNode("id-worker", [defined(seed.libp2pUrl)]);
    const workerPeerId = peerIdOf(defined(worker.libp2pUrl));

    const gateway = await start({
      port: 0,
      dataDir: await tempDir("id-gateway"),
      transport: "both",
      dht: true,
      bootstrapPeers: [defined(seed.libp2pUrl)],
      peers: [{ baseUrl: `/p2p/${workerPeerId}` }],
      allowOpenRehydrate: true,
    });

    await expect(
      chat({
        url: gateway.baseUrl,
        message: "hello, whoever you are",
        sessionId: "e2e-by-id",
      }),
    ).resolves.toBe("hello, whoever you are");
  });

  it("finds nothing with no bootstrap peer, however alive the worker is", {
    timeout: 30_000,
  }, async () => {
    const worker = await startDhtNode("lonely-worker");
    const alone = await seeker([]);

    await expect(
      defined(alone.findPeer)(peerIdOf(defined(worker.libp2pUrl)), {
        signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
      }),
    ).resolves.toBeNull();
  });
});
