import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { createInProcessNode, createMemoryReplayMemory } from "@mesh/node-core";
import {
  canonicalBytes,
  computePolicyDigest,
  type ExecutionEvent,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { createFakeExecutor } from "@mesh/testing";
import { createHttpPeerTransport } from "@mesh/transport-http";
import {
  type CapabilityRecord,
  createLibp2pPeerTransport,
  fetchCheckpointLibp2p,
  type Libp2pPeerTransport,
  peerIdFromSeed,
} from "@mesh/transport-libp2p";
import { afterEach, describe, expect, it, vi } from "vitest";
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

async function startWorker(label: string): Promise<RunningNode> {
  return start({ port: 0, dataDir: await tempDir(label), transport: "libp2p" });
}

async function kill(node: RunningNode): Promise<void> {
  await node.stop();
  running.splice(running.indexOf(node), 1);
}

function dialer(options: Parameters<typeof createLibp2pPeerTransport>[0] = {}) {
  const transport = createLibp2pPeerTransport(options);
  dialers.push(transport);
  return transport;
}

function userMessages(messages: readonly { role: string; text: string }[]): string[] {
  return messages.filter((message) => message.role === "user").map((m) => m.text);
}

describe("libp2p end to end", () => {
  it("P1: client → http gateway → libp2p worker, checkpoint served over libp2p", {
    timeout: 20_000,
  }, async () => {
    const worker = await startWorker("worker");
    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      transport: "both",
      peers: [{ baseUrl: defined(worker.libp2pUrl) }],
    });

    expect(worker.baseUrl).toMatch(/^\/ip4\/127\.0\.0\.1\/tcp\/\d+\/p2p\//);
    expect(gateway.baseUrl).toMatch(/^http:\/\//);

    const sessionId = "e2e-route";
    await expect(
      chat({ url: gateway.baseUrl, message: "hello over libp2p", sessionId }),
    ).resolves.toBe("hello over libp2p");

    const checkpoint = await fetchCheckpointLibp2p(dialer(), defined(worker.libp2pUrl), sessionId);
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

  it("P2: kill the libp2p worker; the gateway continues the session on the next one", {
    timeout: 30_000,
  }, async () => {
    const w2 = await startWorker("w2");
    const w1 = await startWorker("w1");
    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gateway"),
      transport: "both",
      peers: [{ baseUrl: defined(w1.libp2pUrl) }, { baseUrl: defined(w2.libp2pUrl) }],
    });

    const sessionId = "e2e-failover";
    const stateDir = await tempDir("client");
    await expect(
      chat({ url: gateway.baseUrl, message: "turn one", sessionId, stateDir }),
    ).resolves.toBe("turn one");
    await expect(
      fetchCheckpointLibp2p(dialer(), defined(w1.libp2pUrl), sessionId),
    ).resolves.toMatchObject({
      issuerNodeId: w1.nodeId,
      version: 1,
    });

    await kill(w1);

    await expect(
      chat({ url: gateway.baseUrl, message: "turn two", sessionId, stateDir }),
    ).resolves.toBe("turn two");

    const continued = await fetchCheckpointLibp2p(dialer(), defined(w2.libp2pUrl), sessionId);
    expect(continued).toMatchObject({ issuerNodeId: w2.nodeId, version: 2 });
    expect(userMessages(defined(continued).recentMessages)).toEqual(["turn one", "turn two"]);
  });

  it("P3: the peer allowlist decides which workers the gateway may dial", {
    timeout: 20_000,
  }, async () => {
    const worker = await startWorker("worker");
    const workerPeerId = defined(defined(worker.libp2pUrl).split("/p2p/")[1]);
    const stranger = await peerIdFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 7));

    const gated = await start({
      port: 0,
      dataDir: await tempDir("gated"),
      transport: "both",
      peers: [{ baseUrl: defined(worker.libp2pUrl) }],
      allowedPeers: [stranger],
    });
    await expect(
      chat({ url: gated.baseUrl, message: "should not arrive", sessionId: "e2e-deny" }),
    ).rejects.toThrow(/EXECUTOR_UNAVAILABLE/);

    const allowed = await start({
      port: 0,
      dataDir: await tempDir("allowed"),
      transport: "both",
      peers: [{ baseUrl: defined(worker.libp2pUrl) }],
      allowedPeers: [stranger, workerPeerId],
    });
    await expect(
      chat({ url: allowed.baseUrl, message: "allowed through", sessionId: "e2e-allow" }),
    ).resolves.toBe("allowed through");
  });

  const RELAY_CHECKPOINT_TOKEN = "relay-checkpoint-secret";

  it("P5: a worker reserves a relay slot, and work reaches it there", {
    timeout: 30_000,
  }, async () => {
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
      relayPeers: [defined(relay.libp2pUrl)],
      allowOpenRehydrate: true,
      checkpointToken: RELAY_CHECKPOINT_TOKEN,
    });
    const relayed = defined(worker.libp2pUrls).find((address) => address.includes("/p2p-circuit"));
    expect(relayed).toBeDefined();

    const gateway = await start({
      port: 0,
      dataDir: await tempDir("relay-gateway"),
      transport: "both",
      relay: true,
      peers: [{ baseUrl: defined(relayed) }],
      checkpointToken: RELAY_CHECKPOINT_TOKEN,
    });

    const sessionId = "e2e-relayed";
    await expect(
      chat({ url: gateway.baseUrl, message: "hello through a relay", sessionId }),
    ).resolves.toBe("hello through a relay");

    await expect(
      fetchCheckpointLibp2p(dialer(), defined(worker.libp2pUrl), sessionId),
    ).rejects.toThrow(/POLICY_DENY/);

    await expect(
      fetchCheckpointLibp2p(dialer(), defined(worker.libp2pUrl), sessionId, {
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
      fetchCheckpointLibp2p(dialer(), defined(relay.libp2pUrl), sessionId),
    ).resolves.toBeNull();
  });

  it("P4: a --gossip node publishes a verifiable capability record", {
    timeout: 20_000,
  }, async () => {
    const node = await start({
      port: 0,
      dataDir: await tempDir("gossip"),
      transport: "libp2p",
      gossip: true,
    });

    const observer = dialer({ gossip: true });
    await observer.listen(async function* () {});
    const fromNode = new Promise<CapabilityRecord>((resolve) => {
      defined(observer.subscribeCapabilities)((record) => {
        if (record.nodeId === node.nodeId) resolve(record);
      });
    });

    await observer.dial(defined(node.libp2pUrl));

    const record = await fromNode;
    expect(record).toMatchObject({
      protocol: "mesh/1",
      nodeId: node.nodeId,
      peerId: defined(node.libp2pUrl).split("/p2p/")[1],
      executors: ["fake"],
      trustProfile: "owned",
    });
    expect(record.expiresAtMs).toBeGreaterThan(Date.now());
  });

  it("P6: a --gossip gateway places a peer from its record, without probing it", {
    timeout: 30_000,
  }, async () => {
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 61);
    const identity = await createIdentityFromSeed(seed);
    const nodeId = await identity.getNodeId();
    let asked = 0;
    const worker = dialer({
      gossip: true,
      seed,
      identity,
      getCapabilities: () => {
        asked += 1;
        return { protocol: "mesh/1", nodeId, executors: ["fake"], trustProfile: "owned" };
      },
    });
    const workerNode = createInProcessNode({
      identity,
      executor: createFakeExecutor(),
      executorKind: "fake",
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
    });
    const { baseUrl: workerUrl } = await worker.listen((envelope, options) =>
      workerNode.handle(envelope, options),
    );

    const gateway = await start({
      port: 0,
      dataDir: await tempDir("gossip-gateway"),
      transport: "both",
      gossip: true,
      peers: [{ baseUrl: workerUrl }],
    });

    const client = await createIdentityFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 91));
    const send = async (executor?: string): Promise<ExecutionEvent[]> => {
      const policy = { localOnly: false };
      const issuedAtMs = Date.now();
      const unsigned: SignableEnvelope = {
        protocol: "mesh/1",
        messageId: `msg_${randomBytes(6).toString("hex")}`,
        sender: await client.getNodeId(),
        senderPublicKey: Buffer.from(await client.getPublicKey()).toString("hex"),
        payloadType: "chat",
        issuedAtMs,
        expiresAtMs: issuedAtMs + 60_000,
        nonce: randomBytes(12).toString("hex"),
        sessionId: asSessionId(`session_${randomBytes(6).toString("hex")}`),
        requestId: asRequestId(`req_${randomBytes(6).toString("hex")}`),
        policyDigest: await computePolicyDigest(policy),
        payload: { prompt: "PING!", policy, ...(executor === undefined ? {} : { executor }) },
      };
      const envelope = {
        ...unsigned,
        signature: Buffer.from(await client.sign(canonicalBytes(unsigned))).toString("hex"),
      };
      const http = createHttpPeerTransport();
      try {
        const events: ExecutionEvent[] = [];
        for await (const event of (await http.dial(gateway.baseUrl)).execute(envelope)) {
          events.push(event);
        }
        return events;
      } finally {
        await http.close();
      }
    };

    await send();
    await vi.waitFor(() => expect(asked).toBeGreaterThan(0), { timeout: 10_000 });

    const observer = dialer({ gossip: true });
    await observer.listen(async function* () {});
    const workerPeerId = workerUrl.split("/p2p/")[1];
    const republished = new Promise<void>((resolve) => {
      defined(observer.subscribeCapabilities)((record) => {
        if (record.peerId === workerPeerId) resolve();
      });
    });
    await observer.dial(workerUrl);
    await republished;
    asked = 0;

    const events = await send("fake");

    expect(events.filter((event) => event.type === "token").map((e) => e.text)).toEqual(["PONG!"]);
    expect(asked).toBe(0);
  });
});
