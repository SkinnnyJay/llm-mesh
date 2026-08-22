/**
 * M7 gate — the libp2p path an operator can actually run:
 *
 * P1: a client chats through an HTTP gateway whose only worker is reachable
 *     by multiaddr; the worker owns the session and serves its checkpoint
 *     over `/mesh/1/checkpoint/get`
 * P2: kill-node failover across libp2p — the gateway carries the dead worker's
 *     checkpoint onto the surviving one and the transcript continues
 * P3: the peer allowlist gates the data plane — an unlisted worker is not
 *     dialed at all, a listed one still works
 * P4: `--gossip` puts a signed, verifiable capability record on the wire
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createLibp2pPeerTransport,
  fetchCheckpointLibp2p,
  peerIdFromSeed,
  type CapabilityRecord,
  type Libp2pPeerTransport,
} from "@mesh/transport-libp2p";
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
    path.join(os.tmpdir(), `mesh-m7-${label}-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dir);
  return dir;
}

async function start(options: Parameters<typeof startNode>[0]): Promise<RunningNode> {
  const node = await startNode(options);
  running.push(node);
  return node;
}

/** A libp2p-only worker: no HTTP listener at all, only a dialable multiaddr. */
async function startWorker(label: string): Promise<RunningNode> {
  return start({ port: 0, dataDir: await tempDir(label), transport: "libp2p" });
}

/** Stops a node and forgets it, so cleanup does not stop it twice. */
async function kill(node: RunningNode): Promise<void> {
  await node.stop();
  running.splice(running.indexOf(node), 1);
}

/** A throwaway libp2p transport the test uses to inspect nodes directly. */
function dialer(options: Parameters<typeof createLibp2pPeerTransport>[0] = {}) {
  const transport = createLibp2pPeerTransport(options);
  dialers.push(transport);
  return transport;
}

function userMessages(messages: readonly { role: string; text: string }[]): string[] {
  return messages.filter((message) => message.role === "user").map((m) => m.text);
}

describe("M7 gate — libp2p end to end", () => {
  it("P1: client → http gateway → libp2p worker, checkpoint served over libp2p", { timeout: 20_000 }, async () => {
    const worker = await startWorker("worker");
    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      transport: "both",
      peers: [{ baseUrl: worker.libp2pUrl! }],
    });

    expect(worker.baseUrl).toMatch(/^\/ip4\/127\.0\.0\.1\/tcp\/\d+\/p2p\//);
    expect(gateway.baseUrl).toMatch(/^http:\/\//);

    const sessionId = "e2e-m7-route";
    await expect(
      chat({ url: gateway.baseUrl, message: "hello over libp2p", sessionId }),
    ).resolves.toBe("hello over libp2p");

    // The worker executed and owns the session; it says so over its own
    // libp2p checkpoint protocol, not over HTTP (it has no HTTP listener).
    const checkpoint = await fetchCheckpointLibp2p(
      dialer(),
      worker.libp2pUrl!,
      sessionId,
    );
    expect(checkpoint).toMatchObject({
      sessionId,
      version: 1,
      issuerNodeId: worker.nodeId,
      recentMessages: [
        { role: "user", text: "hello over libp2p" },
        { role: "assistant", text: "hello over libp2p" },
      ],
    });
  });

  it("P2: kill the libp2p worker; the gateway continues the session on the next one", { timeout: 30_000 }, async () => {
    const w2 = await startWorker("w2");
    const w1 = await startWorker("w1");
    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      transport: "both",
      peers: [{ baseUrl: w1.libp2pUrl! }, { baseUrl: w2.libp2pUrl! }],
    });

    const sessionId = "e2e-m7-failover";
    await expect(
      chat({ url: gateway.baseUrl, message: "turn one", sessionId }),
    ).resolves.toBe("turn one");
    await expect(
      fetchCheckpointLibp2p(dialer(), w1.libp2pUrl!, sessionId),
    ).resolves.toMatchObject({ issuerNodeId: w1.nodeId, version: 1 });

    await kill(w1);

    await expect(
      chat({ url: gateway.baseUrl, message: "turn two", sessionId }),
    ).resolves.toBe("turn two");

    // The gateway fetched W1's checkpoint over libp2p while W1 was alive and
    // rehydrated W2 with it over libp2p once W1 was gone, so W2 continues the
    // transcript instead of starting an empty session.
    const continued = await fetchCheckpointLibp2p(dialer(), w2.libp2pUrl!, sessionId);
    expect(continued).toMatchObject({ issuerNodeId: w2.nodeId, version: 2 });
    expect(userMessages(continued!.recentMessages)).toEqual(["turn one", "turn two"]);
  });

  it("P3: the peer allowlist decides which workers the gateway may dial", { timeout: 20_000 }, async () => {
    const worker = await startWorker("worker");
    const workerPeerId = worker.libp2pUrl!.split("/p2p/")[1]!;
    const stranger = await peerIdFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 7),
    );

    const gated = await start({
      port: 0,
      dataDir: await tempDir("gated"),
      transport: "both",
      peers: [{ baseUrl: worker.libp2pUrl! }],
      allowedPeers: [stranger],
    });
    await expect(
      chat({ url: gated.baseUrl, message: "should not arrive", sessionId: "e2e-m7-deny" }),
    ).rejects.toThrow(/EXECUTOR_UNAVAILABLE/);

    const allowed = await start({
      port: 0,
      dataDir: await tempDir("allowed"),
      transport: "both",
      peers: [{ baseUrl: worker.libp2pUrl! }],
      allowedPeers: [stranger, workerPeerId],
    });
    await expect(
      chat({ url: allowed.baseUrl, message: "allowed through", sessionId: "e2e-m7-allow" }),
    ).resolves.toBe("allowed through");
  });

  /** Shared by the relayed worker and its gateway; see P5. */
  const RELAY_CHECKPOINT_TOKEN = "relay-checkpoint-secret";

  /**
   * The relay case an operator actually has: a worker whose direct address the
   * gateway is never given. On loopback the direct address would have worked,
   * so the proof is that the gateway is only ever told the relayed one — the
   * split-network version is `tests/e2e/m7-multihost-gate.test.ts`.
   */
  it("P5: a worker reserves a relay slot, and work reaches it there", { timeout: 30_000 }, async () => {
    const relay = await start({
      port: 0,
      dataDir: await tempDir("relay"),
      transport: "libp2p",
      relay: true,
      relayServer: true,
    });

    const workerDir = await tempDir("relayed-worker");
    const worker = await start({
      port: 0,
      dataDir: workerDir,
      transport: "libp2p",
      relay: true,
      relayPeers: [relay.libp2pUrl!],
      // A reservation is a public address, so this worker gets exactly the
      // treatment a --host 0.0.0.0 bind gets: it refuses to start with an open
      // rehydrate door, and it shuts its checkpoint export unless a secret
      // names who may pull the transcript. A real deployment names its issuers;
      // this test takes the explicit opt-out and shares the token.
      allowOpenRehydrate: true,
      checkpointToken: RELAY_CHECKPOINT_TOKEN,
    });
    const relayed = worker.libp2pUrls!.find((address) => address.includes("/p2p-circuit"));
    expect(relayed).toBeDefined();

    const gateway = await start({
      port: 0,
      dataDir: await tempDir("relay-gateway"),
      transport: "both",
      relay: true,
      peers: [{ baseUrl: relayed! }],
      // The same secret authenticates this node to the peer that guards its own.
      checkpointToken: RELAY_CHECKPOINT_TOKEN,
    });

    const sessionId = "e2e-m7-relayed";
    await expect(
      chat({ url: gateway.baseUrl, message: "hello through a relay", sessionId }),
    ).resolves.toBe("hello through a relay");

    // A reservation is dialable by anyone who can reach the relay, so an
    // unauthenticated stranger must not be able to pull the transcript. This is
    // the whole point of keying the export policy on reach rather than on the
    // bind host, which a relayed node leaves on loopback.
    await expect(
      fetchCheckpointLibp2p(dialer(), worker.libp2pUrl!, sessionId),
    ).rejects.toThrow(/POLICY_DENY/);

    // The relay carried the stream; it did not run it. The worker owns the
    // session, and says so over its own checkpoint protocol — to a caller that
    // presents the secret.
    await expect(
      fetchCheckpointLibp2p(dialer(), worker.libp2pUrl!, sessionId, {
        token: RELAY_CHECKPOINT_TOKEN,
      }),
    ).resolves.toMatchObject({
      sessionId,
      issuerNodeId: worker.nodeId,
      recentMessages: [
        { role: "user", text: "hello through a relay" },
        { role: "assistant", text: "hello through a relay" },
      ],
    });
    await expect(
      fetchCheckpointLibp2p(dialer(), relay.libp2pUrl!, sessionId),
    ).resolves.toBeNull();
  });

  it("P4: a --gossip node publishes a verifiable capability record", { timeout: 20_000 }, async () => {
    const node = await start({
      port: 0,
      dataDir: await tempDir("gossip"),
      transport: "libp2p",
      gossip: true,
    });

    const observer = dialer({ gossip: true });
    await observer.listen(async function* () {});
    const fromNode = new Promise<CapabilityRecord>((resolve) => {
      observer.subscribeCapabilities!((record) => {
        if (record.nodeId === node.nodeId) resolve(record);
      });
    });

    // The node publishes when it sees a peer subscribe to the topic.
    await observer.dial(node.libp2pUrl!);

    const record = await fromNode;
    expect(record).toMatchObject({
      protocol: "mesh/1",
      nodeId: node.nodeId,
      peerId: node.libp2pUrl!.split("/p2p/")[1],
      executors: ["fake"],
      trustProfile: "owned",
    });
    expect(record.expiresAtMs).toBeGreaterThan(Date.now());
  });
});
