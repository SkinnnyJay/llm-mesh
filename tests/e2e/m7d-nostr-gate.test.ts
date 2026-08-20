/**
 * M7d gate — optional Nostr discovery, and the trust it does not confer:
 *
 * N1: a node announces itself on a relay, a second node reads that relay and
 *     merges the peer, and real client work then executes on the announcer —
 *     proven by which node's session store holds the transcript
 * N2: an announcement claiming a node id it cannot prove never becomes a peer;
 *     a relay is a pipe, not an authority (ADR 0009)
 * N3: a relay-discovered peer never receives private work — discovery widens
 *     the candidate set and never loosens policy
 * N4: (live relays only, MESH_NOSTR_LIVE=1) the same round trip over real
 *     third-party relays
 *
 * The always-on gates run the real adapter — real Ed25519 announcements, real
 * Nostr events, real verification — against an in-memory relay, so the only
 * absent piece is the websocket.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asSessionId } from "@mesh/domain";
import { createIdentityFromSeed, loadOrCreateIdentity } from "@mesh/identity";
import { canonicalBytes } from "@mesh/protocol";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { afterEach, describe, expect, it } from "vitest";
import {
  createNostrDiscovery,
  MESH_NOSTR_D_TAG,
  MESH_NOSTR_KIND,
} from "../../adapters/discovery-nostr/src/index.js";
import {
  createFakeRelayPool,
  type FakeRelayPool,
} from "../../adapters/discovery-nostr/tests/fake-relay-pool.js";
import { chat, NodeRejectedError } from "../../apps/mesh-client/src/index.js";
import { startNode, type RunningNode } from "../../apps/mesh-node/src/start.js";

const RELAY = "wss://relay.invalid";

const running: RunningNode[] = [];
const dataDirs: string[] = [];

async function stopNodes(): Promise<void> {
  while (running.length > 0) {
    await running.pop()!.stop();
  }
}

afterEach(async () => {
  await stopNodes();
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-m7d-${label}-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dir);
  return dir;
}

async function start(
  options: Partial<Parameters<typeof startNode>[0]> & { dataDir: string },
): Promise<RunningNode> {
  const node = await startNode({ port: 0, ...options });
  running.push(node);
  return node;
}

/** Announces a running node the way `--nostr` does, with that node's own key. */
async function announce(
  pool: FakeRelayPool,
  node: RunningNode,
  dataDir: string,
): Promise<{ close(): Promise<void> }> {
  const discovery = createNostrDiscovery({
    relays: [RELAY],
    nodeId: node.nodeId,
    baseUrl: node.baseUrl,
    identity: await loadOrCreateIdentity(path.join(dataDir, "identity.json")),
    _pool: pool,
  });
  await discovery.advertise();
  return discovery;
}

/** Reads the relay through the real adapter, the way `--nostr-peers` does. */
function browseThroughRelay(pool: FakeRelayPool) {
  return async function* browse(signal: AbortSignal) {
    const discovery = createNostrDiscovery({
      relays: [RELAY],
      nodeId: "node_browser",
      baseUrl: "http://127.0.0.1:0",
      _pool: pool,
    });
    try {
      yield* discovery.browse(signal);
    } finally {
      await discovery.close();
    }
  };
}

async function startGateway(pool: FakeRelayPool): Promise<RunningNode> {
  return start({
    dataDir: await tempDir("gateway"),
    nostrRelays: [RELAY],
    nostrPeers: true,
    nostrPeersTimeoutMs: 500,
    browseNostrPeers: browseThroughRelay(pool),
  });
}

async function peerCount(baseUrl: string): Promise<number> {
  const stats = (await (await fetch(`${baseUrl}/v1/stats`)).json()) as {
    peerCount: number;
  };
  return stats.peerCount;
}

async function transcriptOf(dataDir: string, sessionId: string): Promise<unknown> {
  const store = createSqliteSessionStore(path.join(dataDir, "sessions.sqlite"));
  try {
    return await store.get(asSessionId(sessionId));
  } finally {
    store.close();
  }
}

describe("M7d gate — optional Nostr discovery", () => {
  it("N1: work executes on a peer this node only learned about from a relay", { timeout: 30_000 }, async () => {
    const pool = createFakeRelayPool();
    const workerDir = await tempDir("worker");
    const worker = await start({ dataDir: workerDir });
    const announcer = await announce(pool, worker, workerDir);

    const gatewayDir = await tempDir("gateway");
    const gateway = await start({
      dataDir: gatewayDir,
      nostrRelays: [RELAY],
      nostrPeers: true,
      nostrPeersTimeoutMs: 500,
      browseNostrPeers: browseThroughRelay(pool),
    });

    expect(await peerCount(gateway.baseUrl)).toBe(1);

    const sessionId = `session_${randomUUID()}`;
    await expect(chat({ url: gateway.baseUrl, message: "PING!", sessionId })).resolves.toBe(
      "PONG!",
    );

    await announcer.close();
    await stopNodes();

    // The announcer executed and persisted; the gateway only forwarded.
    await expect(transcriptOf(workerDir, sessionId)).resolves.toMatchObject({
      recentMessages: [
        { role: "user", text: "PING!" },
        { role: "assistant", text: "PONG!" },
      ],
    });
    await expect(transcriptOf(gatewayDir, sessionId)).resolves.toBeNull();
  });

  // The signature is the only thing standing between "a relay said so" and
  // "this node now forwards work there".
  it("N2: an announcement that cannot prove its node id never becomes a peer", async () => {
    const pool = createFakeRelayPool();
    const victim = await createIdentityFromSeed(new Uint8Array(32).fill(9));
    const attacker = await createIdentityFromSeed(new Uint8Array(32).fill(10));
    const nowMs = Date.now();

    const signable = {
      protocol: "mesh/1" as const,
      nodeId: await victim.getNodeId(),
      baseUrl: "http://127.0.0.1:1",
      trustProfile: "owned" as const,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 600_000,
      publicKey: Buffer.from(await attacker.getPublicKey()).toString("hex"),
    };
    await Promise.all(
      pool.publish(
        [RELAY],
        finalizeEvent(
          {
            kind: MESH_NOSTR_KIND,
            created_at: Math.floor(nowMs / 1000),
            tags: [["d", MESH_NOSTR_D_TAG]],
            content: JSON.stringify({
              ...signable,
              signature: Buffer.from(
                await attacker.sign(canonicalBytes(signable)),
              ).toString("hex"),
            }),
          },
          generateSecretKey(),
        ),
      ),
    );

    const gateway = await startGateway(pool);

    expect(await peerCount(gateway.baseUrl)).toBe(0);
    // The relay did carry the event; the mesh layer is what refused it.
    expect(pool.storedEvents()).toHaveLength(1);
  });

  it("N3: a relay-discovered peer never receives private work", async () => {
    const pool = createFakeRelayPool();
    const workerDir = await tempDir("worker");
    const worker = await start({ dataDir: workerDir });
    const announcer = await announce(pool, worker, workerDir);

    const gateway = await startGateway(pool);

    await expect(
      chat({ url: gateway.baseUrl, message: "secret", private: true }),
    ).rejects.toThrow(NodeRejectedError);

    await announcer.close();
  });
});

describe("M7d gate — hostile / degraded relays (controlled mock)", () => {
  it("N5: rate-limited publish leaves the node up; static peers still work", async () => {
    const pool = createFakeRelayPool();
    pool.faults.set(RELAY, "rate-limited");

    const workerDir = await tempDir("n5-worker");
    const worker = await start({ dataDir: workerDir });
    const discovery = createNostrDiscovery({
      relays: [RELAY],
      nodeId: worker.nodeId,
      baseUrl: worker.baseUrl,
      identity: await loadOrCreateIdentity(path.join(workerDir, "identity.json")),
      _pool: pool,
    });
    await expect(discovery.advertise()).rejects.toThrow(/no nostr relay accepted/);
    await discovery.close();

    const gateway = await start({
      dataDir: await tempDir("n5-gateway"),
      peers: [{ baseUrl: worker.baseUrl, trustProfile: "owned" }],
    });
    await expect(
      chat({ url: gateway.baseUrl, message: "PING!", sessionId: `session_${randomUUID()}` }),
    ).resolves.toBe("PONG!");
  });

  it("N6: silent-drop relay yields no discovered peers", async () => {
    const pool = createFakeRelayPool();
    pool.faults.set(RELAY, "silent-drop");

    const workerDir = await tempDir("n6-worker");
    const worker = await start({ dataDir: workerDir });
    // advertise "succeeds" (OK) but nothing is stored for browsers.
    const discovery = createNostrDiscovery({
      relays: [RELAY],
      nodeId: worker.nodeId,
      baseUrl: worker.baseUrl,
      identity: await loadOrCreateIdentity(path.join(workerDir, "identity.json")),
      _pool: pool,
    });
    await discovery.advertise();
    await discovery.close();

    const gateway = await startGateway(pool);
    expect(await peerCount(gateway.baseUrl)).toBe(0);
  });

  it("N7: one honest + one hostile relay still discovers; private work stays denied", async () => {
    const pool = createFakeRelayPool();
    const honest = "wss://honest.invalid";
    const hostile = "wss://hostile.invalid";
    pool.faults.set(hostile, "refuse");

    const workerDir = await tempDir("n7-worker");
    const worker = await start({ dataDir: workerDir });
    const discovery = createNostrDiscovery({
      relays: [honest, hostile],
      nodeId: worker.nodeId,
      baseUrl: worker.baseUrl,
      identity: await loadOrCreateIdentity(path.join(workerDir, "identity.json")),
      _pool: pool,
    });
    const accepted = await discovery.advertise();
    expect(accepted).toContain(honest);
    expect(accepted).not.toContain(hostile);
    await discovery.close();

    const gateway = await start({
      dataDir: await tempDir("n7-gateway"),
      nostrRelays: [honest, hostile],
      nostrPeers: true,
      nostrPeersTimeoutMs: 500,
      browseNostrPeers: async function* browse(signal: AbortSignal) {
        const browser = createNostrDiscovery({
          relays: [honest, hostile],
          nodeId: "node_browser",
          baseUrl: "http://127.0.0.1:0",
          _pool: pool,
        });
        try {
          yield* browser.browse(signal);
        } finally {
          await browser.close();
        }
      },
    });

    expect(await peerCount(gateway.baseUrl)).toBeGreaterThanOrEqual(1);
    await expect(
      chat({ url: gateway.baseUrl, message: "PING!", sessionId: `session_${randomUUID()}` }),
    ).resolves.toBe("PONG!");
    await expect(
      chat({ url: gateway.baseUrl, message: "secret", private: true }),
    ).rejects.toThrow(NodeRejectedError);
  });
});

describe.skipIf(process.env["MESH_NOSTR_LIVE"] !== "1")(
  "M7d gate — live relays (MESH_NOSTR_LIVE=1)",
  () => {
    it("N4: a node announces on real relays and a second node routes work to it", async () => {
      const relays = (
        process.env["MESH_NOSTR_RELAYS"] ?? "wss://relay.damus.io,wss://nos.lol"
      )
        .split(",")
        .map((relay) => relay.trim())
        .filter((relay) => relay.length > 0);

      const workerDir = await tempDir("live-worker");
      await start({ dataDir: workerDir, nostrRelays: relays, nostr: true });

      const gatewayDir = await tempDir("live-gateway");
      const gateway = await start({
        dataDir: gatewayDir,
        nostrRelays: relays,
        nostrPeers: true,
        nostrPeersTimeoutMs: 15_000,
      });

      expect(await peerCount(gateway.baseUrl)).toBeGreaterThan(0);

      const sessionId = `session_${randomUUID()}`;
      await expect(
        chat({ url: gateway.baseUrl, message: "PING!", sessionId }),
      ).resolves.toBe("PONG!");

      await stopNodes();
      await expect(transcriptOf(workerDir, sessionId)).resolves.not.toBeNull();
    }, 90_000);
  },
);
