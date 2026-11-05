import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSoftwareAttestationProvider } from "@mesh/attest";
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createWebCryptoIdentity, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type DataPolicy,
  type Envelope,
  type SignableEnvelope,
  type ExecutionEvent,
} from "@mesh/protocol";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";
import { startNode, type RunningNode } from "../src/start.js";
import type { StartNodeOptions } from "../src/options.js";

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

async function start(options: StartNodeOptions): Promise<RunningNode> {
  const node = await startNode(options);
  running.push(node);
  return node;
}

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-node-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

/** A wildcard bind is reachable at 127.0.0.1; fetch wants a real address. */
function loopbackUrl(baseUrl: string): string {
  return baseUrl.replace("0.0.0.0", "127.0.0.1");
}

/** Binds an ephemeral port and releases it, so nothing is listening there. */
async function closedPortUrl(): Promise<string> {
  const server = net.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("expected a TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

async function signEnvelope(
  identity: IdentityProvider,
  prompt: string,
  sessionId = `session_${randomUUID()}`,
  policy: DataPolicy = { localOnly: false },
): Promise<Envelope> {
  const issuedAtMs = Date.now();
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${randomUUID()}`,
    sender: await identity.getNodeId(),
    senderPublicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
    payloadType: "chat",
    issuedAtMs,
    expiresAtMs: issuedAtMs + 60_000,
    nonce: randomUUID(),
    sessionId: asSessionId(sessionId),
    requestId: asRequestId(`req_${randomUUID()}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  const signature = await identity.sign(canonicalBytes(unsigned));
  return { ...unsigned, signature: Buffer.from(signature).toString("hex") };
}

async function executeAgainst(
  baseUrl: string,
  prompt: string,
  sessionId?: string,
  policy?: DataPolicy,
): Promise<ExecutionEvent[]> {
  const identity = await createWebCryptoIdentity();
  const envelope = await signEnvelope(identity, prompt, sessionId, policy);
  const transport = createHttpPeerTransport();
  try {
    const connection = await transport.dial(baseUrl);
    const events: ExecutionEvent[] = [];
    for await (const event of connection.execute(envelope)) {
      events.push(event);
    }
    return events;
  } finally {
    await transport.close();
  }
}

describe("startNode bind hardening", () => {
  it("releases bound transports when post-bind discovery fails", async () => {
    const port = Number(new URL(await closedPortUrl()).port);
    await expect(
      startNode({
        host: "127.0.0.1",
        port,
        dataDir: await tempDataDir(),
        mdnsPeers: true,
        browsePeers: async function* () {
          throw new Error("simulated discovery failure");
        },
      }),
    ).rejects.toThrow("simulated discovery failure");

    await expect(start({ host: "127.0.0.1", port, dataDir: await tempDataDir() })).resolves.toBeDefined();
  });

  it("stops idempotently when concurrent shutdown paths race", async () => {
    const node = await start({ host: "127.0.0.1", port: 0, dataDir: await tempDataDir() });

    await expect(Promise.all([node.stop(), node.stop(), node.stop()])).resolves.toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "restricts an existing data directory to its owner",
    async () => {
      const dataDir = await tempDataDir();
      await chmod(dataDir, 0o755);

      await start({ host: "127.0.0.1", port: 0, dataDir });

      expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
    },
  );

  it("rejects a non-loopback host without --insecure", async () => {
    await expect(
      startNode({ host: "0.0.0.0", insecure: false, port: 0, dataDir: await tempDataDir() }),
    ).rejects.toThrow("refusing non-loopback cleartext bind");
  });

  it("allows 127.0.0.1 without --insecure", async () => {
    const node = await start({ host: "127.0.0.1", port: 0, dataDir: await tempDataDir() });
    expect(node.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });

  it("allows a non-loopback host when --insecure is set", async () => {
    const node = await start({
      host: "0.0.0.0",
      insecure: true,
      port: 0,
      dataDir: await tempDataDir(),
      allowOpenRehydrate: true,
    });
    expect(node.baseUrl).toMatch(/^http:\/\//);
  });
});

// Loopback keeps the frictionless first run; a node anyone can reach must say
// whose session state it will take.
describe("startNode non-loopback rehydrate gate", () => {
  it("refuses a non-loopback bind while any signer may rehydrate", async () => {
    await expect(
      startNode({
        host: "0.0.0.0",
        insecure: true,
        port: 0,
        dataDir: await tempDataDir(),
      }),
    ).rejects.toThrow("open rehydrate door");
  });

  it("starts non-loopback once an issuer is named", async () => {
    const node = await start({
      host: "0.0.0.0",
      insecure: true,
      port: 0,
      dataDir: await tempDataDir(),
      allowedCheckpointIssuers: ["node_owned_peer"],
    });

    expect(node.baseUrl).toMatch(/^http:\/\//);
  });

  it("starts non-loopback with the explicit --allow-open-rehydrate opt-out", async () => {
    const node = await start({
      host: "0.0.0.0",
      insecure: true,
      port: 0,
      dataDir: await tempDataDir(),
      allowOpenRehydrate: true,
    });

    expect(node.baseUrl).toMatch(/^http:\/\//);
  });

  it("leaves a loopback bind alone", async () => {
    const node = await start({ port: 0, dataDir: await tempDataDir() });

    expect(node.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });
});

describe("startNode checkpoint issuer gate", () => {
  it("refuses to start when the gate is on and no issuer is allowlisted", async () => {
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        requireAllowedIssuers: true,
      }),
    ).rejects.toThrow("--allowed-issuer");
  });

  it("starts when the gate is on and an issuer is allowlisted", async () => {
    const node = await start({
      port: 0,
      dataDir: await tempDataDir(),
      requireAllowedIssuers: true,
      allowedCheckpointIssuers: ["node_owned_peer"],
    });

    expect(node.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });

  it("starts with an open allowlist when the gate is off", async () => {
    const node = await start({ port: 0, dataDir: await tempDataDir() });

    expect(node.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });
});

describe("startNode executor selection", () => {
  it("defaults to the fake executor and answers PING! with PONG!", async () => {
    const node = await start({ port: 0, dataDir: await tempDataDir() });

    const events = await executeAgainst(node.baseUrl, "PING!");

    expect(events.map((event) => event.type)).toEqual([
      "accepted",
      "token",
      // The fake reports usage like a real model (ADR 0026).
      "usage",
      "completed",
      "checkpoint",
    ]);
    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });

  it("uses the Ollama executor when selected, failing EXECUTOR_UNAVAILABLE if the daemon is down", async () => {
    const node = await start({
      port: 0,
      dataDir: await tempDataDir(),
      executor: "ollama",
      ollamaUrl: await closedPortUrl(),
      model: "llama3.2",
    });

    const events = await executeAgainst(node.baseUrl, "hello");

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
  });

  it("rejects an unknown executor name", async () => {
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        executor: "gpu-farm" as "fake",
      }),
    ).rejects.toThrow();
  });
});

describe("startNode checkpoint routes", () => {
  it("exports a signed checkpoint after a chat and rehydrates it onto a fresh node", async () => {
    const sessionId = `session_${randomUUID()}`;
    const source = await start({ port: 0, dataDir: await tempDataDir() });
    await executeAgainst(source.baseUrl, "PING!", sessionId);

    const exported = await fetch(`${source.baseUrl}/v1/sessions/${sessionId}/checkpoint`);
    expect(exported.status).toBe(200);
    const checkpoint = await exported.json();
    expect(checkpoint).toMatchObject({
      sessionId,
      version: 1,
      recentMessages: [
        { role: "user", text: "PING!" },
        { role: "assistant", text: "PONG!" },
      ],
    });

    const target = await start({ port: 0, dataDir: await tempDataDir() });
    const rehydrated = await fetch(`${target.baseUrl}/v1/sessions/rehydrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(checkpoint),
    });

    expect(rehydrated.status).toBe(200);
    await expect(rehydrated.json()).resolves.toEqual({ ok: true });
    const reexported = await fetch(`${target.baseUrl}/v1/sessions/${sessionId}/checkpoint`);
    await expect(reexported.json()).resolves.toEqual(checkpoint);
  });

  it("keeps the export open on loopback with no token, for local demos", async () => {
    const sessionId = `session_${randomUUID()}`;
    const node = await start({ port: 0, dataDir: await tempDataDir() });
    await executeAgainst(node.baseUrl, "PING!", sessionId);

    const response = await fetch(`${node.baseUrl}/v1/sessions/${sessionId}/checkpoint`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ sessionId });
  });

  // A reachable node with no shared secret would hand any caller a transcript.
  it("refuses to export beyond loopback until a token or an opt-out is set", async () => {
    const sessionId = `session_${randomUUID()}`;
    const node = await start({
      host: "0.0.0.0",
      insecure: true,
      port: 0,
      dataDir: await tempDataDir(),
      allowOpenRehydrate: true,
    });
    await executeAgainst(loopbackUrl(node.baseUrl), "PING!", sessionId);

    const response = await fetch(
      `${loopbackUrl(node.baseUrl)}/v1/sessions/${sessionId}/checkpoint`,
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: MeshErrorCode.PolicyDeny },
    });
  });

  it("exports beyond loopback to the configured token only", async () => {
    const sessionId = `session_${randomUUID()}`;
    const node = await start({
      host: "0.0.0.0",
      insecure: true,
      port: 0,
      dataDir: await tempDataDir(),
      allowOpenRehydrate: true,
      checkpointToken: "s3cret",
    });
    const url = `${loopbackUrl(node.baseUrl)}/v1/sessions/${sessionId}/checkpoint`;
    await executeAgainst(loopbackUrl(node.baseUrl), "PING!", sessionId);

    const authorized = await fetch(url, {
      headers: { authorization: "Bearer s3cret" },
    });
    expect(authorized.status).toBe(200);
    await expect(authorized.json()).resolves.toMatchObject({ sessionId });

    const wrong = await fetch(url, { headers: { authorization: "Bearer guess" } });
    expect(wrong.status).toBe(401);
    await wrong.body?.cancel();
  });

  it("exports beyond loopback without a token under --allow-open-checkpoints", async () => {
    const sessionId = `session_${randomUUID()}`;
    const node = await start({
      host: "0.0.0.0",
      insecure: true,
      port: 0,
      dataDir: await tempDataDir(),
      allowOpenRehydrate: true,
      allowOpenCheckpoints: true,
    });
    await executeAgainst(loopbackUrl(node.baseUrl), "PING!", sessionId);

    const response = await fetch(
      `${loopbackUrl(node.baseUrl)}/v1/sessions/${sessionId}/checkpoint`,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ sessionId });
  });

  it("hands a gateway its worker's checkpoint when both share the token", async () => {
    const sessionId = `session_${randomUUID()}`;
    const worker = await start({
      port: 0,
      dataDir: await tempDataDir(),
      checkpointToken: "s3cret",
    });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      checkpointToken: "s3cret",
      peers: [{ baseUrl: worker.baseUrl }],
    });

    await executeAgainst(gateway.baseUrl, "PING!", sessionId);

    // The gateway caches what it pulled from the worker, so its own export
    // proves the guarded fetch succeeded.
    const cached = await fetch(`${gateway.baseUrl}/v1/sessions/${sessionId}/checkpoint`, {
      headers: { authorization: "Bearer s3cret" },
    });
    expect(cached.status).toBe(200);
    await expect(cached.json()).resolves.toMatchObject({ sessionId });
  });

  it("returns 404 for a session the node has never seen", async () => {
    const node = await start({ port: 0, dataDir: await tempDataDir() });

    const response = await fetch(`${node.baseUrl}/v1/sessions/session_unknown/checkpoint`);

    expect(response.status).toBe(404);
    await response.body?.cancel();
  });
});

describe("startNode capabilities", () => {
  it("exposes GET /v1/capabilities with nodeId matching identity and selected executor", async () => {
    const node = await start({ port: 0, dataDir: await tempDataDir(), executor: "fake" });

    const response = await fetch(`${node.baseUrl}/v1/capabilities`);
    expect(response.status).toBe(200);
    const caps = await response.json();
    expect(caps).toEqual({
      protocol: "mesh/1",
      nodeId: node.nodeId,
      executors: ["fake"],
      trustProfile: "owned",
    });
  });
});

describe("startNode attestation", () => {
  it("exposes GET /v1/attestation with evidence a peer can verify", async () => {
    const node = await start({ port: 0, dataDir: await tempDataDir(), executor: "fake" });

    const response = await fetch(`${node.baseUrl}/v1/attestation`);
    expect(response.status).toBe(200);
    const evidence = (await response.json()) as { nodeId: string; claims: Record<string, string> };

    expect(evidence.nodeId).toBe(node.nodeId);
    expect(evidence.claims.executor).toBe("fake");

    // A peer verifies with its own key material, never the issuer's.
    const peer = createSoftwareAttestationProvider({ identity: await createWebCryptoIdentity() });
    expect(await peer.verify(evidence)).toBe(true);
    expect(await peer.verify({ ...evidence, nodeId: "node_deadbeef" })).toBe(false);
  });
});

describe("startNode stats", () => {
  it("GET /v1/stats returns nodeId matching identity, numeric startedAtMs, and http transport", async () => {
    const node = await start({ port: 0, dataDir: await tempDataDir() });

    const response = await fetch(`${node.baseUrl}/v1/stats`);
    expect(response.status).toBe(200);
    const stats = await response.json() as Record<string, unknown>;
    expect(stats.nodeId).toBe(node.nodeId);
    expect(typeof stats.startedAtMs).toBe("number");
    expect(stats.startedAtMs).toBeGreaterThan(0);
    expect(stats.baseUrl).toBe(node.baseUrl);
    expect(stats.sessionCount).toBeGreaterThanOrEqual(0);
    expect(stats.peerCount).toBe(0);
    expect(stats.transport).toBe("http");
  });

  it("sessionCount increments after a chat", async () => {
    const node = await start({ port: 0, dataDir: await tempDataDir() });

    await executeAgainst(node.baseUrl, "PING!");

    const response = await fetch(`${node.baseUrl}/v1/stats`);
    const stats = await response.json() as Record<string, unknown>;
    expect(stats.sessionCount).toBeGreaterThanOrEqual(1);
  });

  it("peerCount reflects configured peers", async () => {
    const worker = await start({ port: 0, dataDir: await tempDataDir() });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      peers: [{ baseUrl: worker.baseUrl }],
    });

    const response = await fetch(`${gateway.baseUrl}/v1/stats`);
    const stats = await response.json() as Record<string, unknown>;
    expect(stats.peerCount).toBe(1);
  });
});

describe("startNode transport selection", () => {
  it("binds a dialable multiaddr and no http url with --transport libp2p", async () => {
    const node = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "libp2p",
    });

    expect(node.baseUrl).toMatch(/^\/ip4\/127\.0\.0\.1\/tcp\/\d+\/p2p\/.+/);
    expect(node.libp2pUrl).toBe(node.baseUrl);
  });

  it("binds both listeners with --transport both, keeping http as the base url", async () => {
    const node = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "both",
    });

    expect(node.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(node.libp2pUrl).toMatch(/\/p2p\//);
    const stats = (await (await fetch(`${node.baseUrl}/v1/stats`)).json()) as Record<
      string,
      unknown
    >;
    expect(stats.transport).toBe("both");
  });

  it("forwards work to a peer addressed by multiaddr", async () => {
    const worker = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "libp2p",
    });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "both",
      peers: [{ baseUrl: worker.baseUrl }],
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!", undefined, {
      localOnly: false,
      sensitivity: "private",
    });

    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });

  it("refuses circuit relay flags without a libp2p listener", async () => {
    await expect(
      startNode({ port: 0, dataDir: await tempDataDir(), relayServer: true }),
    ).rejects.toThrow("circuit relay is a libp2p feature");
  });

  it("refuses a relay reservation without the circuit transport", async () => {
    // Silently not reserving would leave the node believing it is reachable.
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        transport: "libp2p",
        relayPeers: ["/ip4/127.0.0.1/tcp/1/p2p/12D3KooWRCMki21ggLZopoQYdjfPDcNJrQfAZs9VcV1yZXpzgzwb"],
      }),
    ).rejects.toThrow("--relay-peer reserves a slot on a relay; pass --relay too");
  });

  it("refuses libp2p listener options without a libp2p listener", async () => {
    await expect(
      startNode({ port: 0, dataDir: await tempDataDir(), libp2pPort: 4001 }),
    ).rejects.toThrow("--libp2p-port and --announce configure the libp2p listener");
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        announceAddresses: ["/dns4/relay/tcp/4001"],
      }),
    ).rejects.toThrow("--libp2p-port and --announce configure the libp2p listener");
  });

  it("advertises the announced address instead of the bound one", async () => {
    const node = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "libp2p",
      libp2pPort: 0,
      // Circuit-shaped announce: not a bind port, so ephemeral libp2p is fine.
      announceAddresses: ["/dns4/localhost/tcp/9/p2p/12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg/p2p-circuit"],
    });

    expect(node.libp2pUrls).toEqual([
      expect.stringMatching(
        /^\/dns4\/localhost\/tcp\/9\/p2p\/12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg\/p2p-circuit\/p2p\/12D3Koo\w+$/,
      ),
    ]);
  });

  it("refuses a direct TCP announce without a fixed libp2p port", async () => {
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        transport: "libp2p",
        libp2pPort: 0,
        announceAddresses: ["/dns4/localhost/tcp/4001"],
      }),
    ).rejects.toThrow("--announce with a /tcp/ address needs a fixed --libp2p-port");
  });

  it("refuses nat traversal flags without a libp2p listener", async () => {
    await expect(
      startNode({ port: 0, dataDir: await tempDataDir(), autoNat: true }),
    ).rejects.toThrow("NAT traversal is a libp2p feature");
    await expect(
      startNode({ port: 0, dataDir: await tempDataDir(), dcutr: true }),
    ).rejects.toThrow("NAT traversal is a libp2p feature");
  });

  it("still forwards work to a libp2p peer with nat traversal on", async () => {
    const worker = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "libp2p",
      autoNat: true,
      dcutr: true,
      relay: true,
    });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "both",
      autoNat: true,
      dcutr: true,
      relay: true,
      peers: [{ baseUrl: worker.baseUrl }],
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!", undefined, {
      localOnly: false,
      sensitivity: "private",
    });

    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });

  it("refuses dht flags without a libp2p listener", async () => {
    await expect(
      startNode({ port: 0, dataDir: await tempDataDir(), dht: true }),
    ).rejects.toThrow("the DHT is a libp2p feature");
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        bootstrapPeers: ["/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg"],
      }),
    ).rejects.toThrow("the DHT is a libp2p feature");
  });

  it("refuses bootstrap peers without --dht", async () => {
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        transport: "libp2p",
        bootstrapPeers: ["/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg"],
      }),
    ).rejects.toThrow("--bootstrap seeds the DHT routing table");
  });

  it("still forwards work to a libp2p peer with the dht on", async () => {
    // The DHT dials peers nobody named, so both nodes are reachable by
    // strangers and must say what they accept — the same refusal a
    // --host 0.0.0.0 bind gets.
    const worker = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "libp2p",
      dht: true,
      allowOpenRehydrate: true,
    });
    // No --bootstrap: the worker multiaddr passed as --peer seeds the table.
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "both",
      dht: true,
      peers: [{ baseUrl: worker.baseUrl }],
      allowOpenRehydrate: true,
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!", undefined, {
      localOnly: false,
      sensitivity: "private",
    });

    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });

  // An allowlist that quietly does nothing is worse than no allowlist.
  it("refuses a peer allowlist without a libp2p listener", async () => {
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        allowedPeers: ["12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg"],
      }),
    ).rejects.toThrow("--allowed-peer gates libp2p connections");
  });

  it("refuses to forward to a libp2p peer the allowlist excludes", async () => {
    const worker = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "libp2p",
    });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "both",
      peers: [{ baseUrl: worker.baseUrl }],
      // A real peer id, just not this worker's.
      allowedPeers: ["12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg"],
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!");

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
  });

  it("refuses to dial a multiaddr peer when only http is bound", async () => {
    const worker = await start({
      port: 0,
      dataDir: await tempDataDir(),
      transport: "libp2p",
    });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      peers: [{ baseUrl: worker.baseUrl }],
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!");

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
  });
});

describe("startNode mDNS peers", () => {
  it("routes work to a discovered peer when the static peer is dead", async () => {
    const worker = await start({ port: 0, dataDir: await tempDataDir() });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      peers: [{ baseUrl: await closedPortUrl() }],
      mdnsPeers: true,
      mdnsPeersTimeoutMs: 200,
      browsePeers: async function* () {
        yield { baseUrl: worker.baseUrl, nodeId: worker.nodeId };
      },
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!");

    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });

  it("ignores its own advertisement instead of forwarding work to itself", async () => {
    const dataDir = await tempDataDir();
    const first = await start({ port: 0, dataDir });
    const selfNodeId = first.nodeId;
    await first.stop();
    running.pop();

    const node = await start({
      port: 0,
      dataDir,
      mdnsPeers: true,
      mdnsPeersTimeoutMs: 200,
      browsePeers: async function* () {
        yield { baseUrl: "http://127.0.0.1:9", nodeId: selfNodeId };
      },
    });

    const stats = (await (await fetch(`${node.baseUrl}/v1/stats`)).json()) as Record<
      string,
      unknown
    >;
    expect(stats.peerCount).toBe(0);
  });

  // Anyone on the LAN can publish an mDNS record, so a discovered address is a
  // claim, not a fact. Treating it as owned would hand private prompts to any
  // machine that shouts on the local network.
  it("never forwards private work to a peer that only mDNS vouched for", async () => {
    const discovered = await start({ port: 0, dataDir: await tempDataDir() });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      mdnsPeers: true,
      mdnsPeersTimeoutMs: 200,
      browsePeers: async function* () {
        yield { baseUrl: discovered.baseUrl, nodeId: discovered.nodeId };
      },
    });

    const events = await executeAgainst(gateway.baseUrl, "secret", undefined, {
      localOnly: false,
      sensitivity: "private",
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.PolicyDeny },
    });
  });

  it("still routes normal work to a discovered peer", async () => {
    const discovered = await start({ port: 0, dataDir: await tempDataDir() });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      mdnsPeers: true,
      mdnsPeersTimeoutMs: 200,
      browsePeers: async function* () {
        yield { baseUrl: discovered.baseUrl, nodeId: discovered.nodeId };
      },
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!");

    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });
});

describe("startNode nostr discovery", () => {
  // A discovery feature with nowhere to speak is worse than one that is off,
  // and there is no default relay set to fall back on (invariant 1).
  it("refuses --nostr without a relay", async () => {
    await expect(
      startNode({ port: 0, dataDir: await tempDataDir(), nostr: true }),
    ).rejects.toThrow(/need at least one --nostr-relay/);
  });

  it("refuses --nostr-peers without a relay", async () => {
    await expect(
      startNode({ port: 0, dataDir: await tempDataDir(), nostrPeers: true }),
    ).rejects.toThrow(/need at least one --nostr-relay/);
  });

  it("routes work to a peer found on a relay when the static peer is dead", async () => {
    const worker = await start({ port: 0, dataDir: await tempDataDir() });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      peers: [{ baseUrl: await closedPortUrl() }],
      nostrRelays: ["wss://relay.test"],
      nostrPeers: true,
      nostrPeersTimeoutMs: 200,
      browseNostrPeers: async function* () {
        yield { baseUrl: worker.baseUrl, nodeId: worker.nodeId };
      },
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!");

    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });

  // A relay is a pipe anyone can write to. Even a signature only proves which
  // key spoke, so a relay-discovered peer is never trusted with private work.
  it("never forwards private work to a peer that only a relay vouched for", async () => {
    const discovered = await start({ port: 0, dataDir: await tempDataDir() });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      nostrRelays: ["wss://relay.test"],
      nostrPeers: true,
      nostrPeersTimeoutMs: 200,
      browseNostrPeers: async function* () {
        yield { baseUrl: discovered.baseUrl, nodeId: discovered.nodeId };
      },
    });

    const events = await executeAgainst(gateway.baseUrl, "secret", undefined, {
      localOnly: false,
      sensitivity: "private",
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.PolicyDeny },
    });
  });

  it("ignores its own announcement instead of forwarding work to itself", async () => {
    const dataDir = await tempDataDir();
    const first = await start({ port: 0, dataDir });
    const selfNodeId = first.nodeId;
    await first.stop();
    running.pop();

    const node = await start({
      port: 0,
      dataDir,
      nostrRelays: ["wss://relay.test"],
      nostrPeers: true,
      nostrPeersTimeoutMs: 200,
      browseNostrPeers: async function* () {
        yield { baseUrl: "http://127.0.0.1:9", nodeId: selfNodeId };
      },
    });

    const stats = (await (await fetch(`${node.baseUrl}/v1/stats`)).json()) as Record<
      string,
      unknown
    >;
    expect(stats.peerCount).toBe(0);
  });

  // Invariant 1: no relay is a required dependency. Every relay being dead has
  // to cost an announcement, not the node.
  it("starts and serves work when every relay is unreachable", async () => {
    const node = await start({
      port: 0,
      dataDir: await tempDataDir(),
      nostrRelays: ["ws://127.0.0.1:1"],
      nostr: true,
    });

    const events = await executeAgainst(node.baseUrl, "PING!");

    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });
});

describe("startNode persistent identity", () => {
  it("keeps the same nodeId across a stop/restart with the same data-dir", async () => {
    const dataDir = await tempDataDir();

    const first = await start({ port: 0, dataDir });
    const firstNodeId = first.nodeId;
    const firstHealth = await (await fetch(`${first.baseUrl}/health`)).json();
    await first.stop();
    running.pop();

    const second = await start({ port: 0, dataDir });
    const secondNodeId = second.nodeId;
    const secondHealth = await (await fetch(`${second.baseUrl}/health`)).json();

    expect(secondNodeId).toBe(firstNodeId);
    expect(secondHealth).toMatchObject({ ok: true, nodeId: firstNodeId });
    expect(firstHealth).toMatchObject({ ok: true, nodeId: firstNodeId });
  });

  it("assigns a different nodeId for a different data-dir", async () => {
    const dirA = await tempDataDir();
    const dirB = await tempDataDir();

    const nodeA = await start({ port: 0, dataDir: dirA });
    const nodeB = await start({ port: 0, dataDir: dirB });

    expect(nodeA.nodeId).not.toBe(nodeB.nodeId);
  });
});

describe("startNode static peers", () => {
  it("reports EXECUTOR_UNAVAILABLE when the peer is not reachable", async () => {
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      peers: [{ baseUrl: await closedPortUrl() }],
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!");

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ExecutorUnavailable },
    });
  });

  it("rejects a peer that is not a url", async () => {
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        peers: [{ baseUrl: "node-b" }],
      }),
    ).rejects.toThrow();
  });

  it("rejects an unknown trust profile", async () => {
    await expect(
      startNode({
        port: 0,
        dataDir: await tempDataDir(),
        peers: [
          {
            baseUrl: "http://127.0.0.1:8788",
            trustProfile: "friendly" as "public",
          },
        ],
      }),
    ).rejects.toThrow();
  });

  it("denies private work instead of dialing a public peer", async () => {
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      peers: [{ baseUrl: await closedPortUrl(), trustProfile: "public" }],
    });

    const events = await executeAgainst(gateway.baseUrl, "secret", undefined, {
      localOnly: false,
      sensitivity: "private",
    });

    // A dial attempt would surface EXECUTOR_UNAVAILABLE from the closed port.
    expect(events).toEqual([
      {
        requestId: expect.any(String),
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.PolicyDeny,
          message: "no owned peer for private work",
        },
      },
    ]);
  });

  it("forwards private work to an owned peer", async () => {
    const worker = await start({ port: 0, dataDir: await tempDataDir() });
    const gateway = await start({
      port: 0,
      dataDir: await tempDataDir(),
      peers: [{ baseUrl: worker.baseUrl, trustProfile: "owned" }],
    });

    const events = await executeAgainst(gateway.baseUrl, "PING!", undefined, {
      localOnly: false,
      sensitivity: "private",
    });

    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
  });
});

// ---------------------------------------------------------------------------
// D0: cli-agent startup gate tests
// ---------------------------------------------------------------------------

describe("startNode — cli-agent D0 startup gate", () => {
  it("refuses to start cli-agent executor on non-loopback bind without --allow-cli-agent-public", async () => {
    await expect(
      startNode({
        host: "0.0.0.0",
        port: 0,
        insecure: true,
        dataDir: await tempDataDir(),
        executor: "cli-agent",
      }),
    ).rejects.toThrow(/refusing cli-agent executor on a node reachable beyond loopback/);
  });

  it("starts cli-agent executor on loopback without --allow-cli-agent-public", async () => {
    const fakeAcpx = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../adapters/executor-cli-agent/tests/bin/fake-acpx.mjs",
    );
    const node = await start({
      host: "127.0.0.1",
      port: 0,
      dataDir: await tempDataDir(),
      executor: "cli-agent",
      cliAgentBinary: fakeAcpx,
      cliAgentAgent: "claude",
    });
    expect(node.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });

  it("starts cli-agent executor on non-loopback when --allow-cli-agent-public is set", async () => {
    const fakeAcpx = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../adapters/executor-cli-agent/tests/bin/fake-acpx.mjs",
    );
    const node = await start({
      host: "0.0.0.0",
      port: 0,
      insecure: true,
      dataDir: await tempDataDir(),
      executor: "cli-agent",
      cliAgentBinary: fakeAcpx,
      cliAgentAgent: "claude",
      allowCliAgentPublic: true,
      allowOpenRehydrate: true,
    });
    expect(node.baseUrl).toMatch(/^http:\/\//);
  });

  it("advertises toolExecuting=true in capabilities when executor is cli-agent", async () => {
    const fakeAcpx = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../adapters/executor-cli-agent/tests/bin/fake-acpx.mjs",
    );
    const node = await start({
      host: "127.0.0.1",
      port: 0,
      dataDir: await tempDataDir(),
      executor: "cli-agent",
      cliAgentBinary: fakeAcpx,
      cliAgentAgent: "claude",
    });
    const res = await fetch(`${node.baseUrl}/v1/capabilities`);
    expect(res.ok).toBe(true);
    const caps = await res.json() as Record<string, unknown>;
    expect(caps["toolExecuting"]).toBe(true);
    expect(caps["executors"]).toContain("cli-agent");
  });
});
