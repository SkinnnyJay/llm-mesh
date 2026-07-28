import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { tcp } from "@libp2p/tcp";
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { createInProcessNode, createMemoryReplayMemory } from "@mesh/node-core";
import {
  buildSignableEnvelope,
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { createFakeExecutor } from "@mesh/testing";
import { multiaddr } from "@multiformats/multiaddr";
import { createLibp2p } from "libp2p";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLibp2pPeerTransport,
  KAD_DHT_PROTOCOL,
  type Libp2pPeerTransport,
} from "../src/index.js";

const CLOCK = 1_000;
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 201);

const open: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (open.length > 0) {
    // libp2p TCP teardown can throw transient `reset EINVAL` under parallel
    // close; the suite only cares that we release the ports.
    await open.pop()!.close().catch(() => {});
  }
});

function track(transport: Libp2pPeerTransport): Libp2pPeerTransport {
  open.push(transport);
  return transport;
}

/** True when the node serves `protocol` to a stranger that dials it. */
async function answers(address: string, protocol: string): Promise<boolean> {
  const dialer = await createLibp2p({
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
  });
  try {
    const connection = await dialer.dial(multiaddr(address));
    const stream = await connection.newStream(protocol);
    await stream.close();
    return true;
  } catch {
    return false;
  } finally {
    await dialer.stop();
  }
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

/**
 * A freshly bootstrapped node's routing table fills asynchronously (the dial
 * returns before identify names the peer's protocols), so the first query can
 * legitimately find nothing. Retry rather than sleep on a guess.
 */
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

async function buildEnvelope(prompt: string): Promise<Envelope> {
  const senderIdentity = await createIdentityFromSeed(CLIENT_SEED);
  const policy = { localOnly: false };
  const base: Envelope = {
    protocol: "mesh/1",
    messageId: "msg_dht1",
    sender: await senderIdentity.getNodeId(),
    senderPublicKey: Buffer.from(await senderIdentity.getPublicKey()).toString("hex"),
    payloadType: "chat",
    issuedAtMs: CLOCK,
    expiresAtMs: CLOCK + 60_000,
    nonce: "nonce_msg_dht1",
    sessionId: asSessionId("session_dht1"),
    requestId: asRequestId("req_dht1"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
    signature: "placeholder",
  };
  const signature = await senderIdentity.sign(
    canonicalBytes(buildSignableEnvelope(base)),
  );
  return { ...base, signature: Buffer.from(signature).toString("hex") };
}

/**
 * These run on loopback with an operator-supplied bootstrap node standing in
 * for whatever a real deployment uses. They prove routing works over a mesh
 * DHT the three nodes form themselves — not that it scales, resists eclipse,
 * or survives churn (ADR 0008).
 *
 * Every case starts real libp2p nodes and some run bounded DHT queries, so
 * none of them fit vitest's 5s default budget under load.
 */
describe("Kad-DHT peer routing", () => {
  it("does not answer the mesh kad protocol by default", { timeout: 20_000 }, async () => {
    const transport = track(createLibp2pPeerTransport());
    const { baseUrl } = await transport.listen(async function* () {});

    await expect(answers(baseUrl, KAD_DHT_PROTOCOL)).resolves.toBe(false);
  });

  it("answers the mesh kad protocol, and never the IPFS one, once dht is on", { timeout: 20_000 }, async () => {
    const transport = track(createLibp2pPeerTransport({ dht: true }));
    const { baseUrl } = await transport.listen(async function* () {});

    await expect(answers(baseUrl, KAD_DHT_PROTOCOL)).resolves.toBe(true);
    // Joining the public Amino DHT is a different decision than joining a mesh.
    await expect(answers(baseUrl, "/ipfs/kad/1.0.0")).resolves.toBe(false);
  });

  it("refuses findPeer when the dht is off", { timeout: 20_000 }, async () => {
    const transport = track(createLibp2pPeerTransport());
    await transport.listen(async function* () {});

    await expect(transport.findPeer!("12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg"))
      .rejects.toThrow("dht not enabled");
  });

  // The point of the milestone: C was never told about B.
  it("routes a node to a peer it was never configured with", { timeout: 20_000 }, async () => {
    const bootstrap = track(createLibp2pPeerTransport({ dht: true }));
    const { baseUrl: bootstrapUrl } = await bootstrap.listen(async function* () {});

    const target = track(
      createLibp2pPeerTransport({ dht: true, bootstrapPeers: [bootstrapUrl] }),
    );
    const { baseUrl: targetUrl } = await target.listen(async function* () {});

    const seeker = track(
      createLibp2pPeerTransport({ dht: true, bootstrapPeers: [bootstrapUrl] }),
    );
    await seeker.listen(async function* () {});

    const targetPeerId = peerIdOf(targetUrl);
    const found = await findPeerEventually(seeker, targetPeerId);

    expect(found).not.toBeNull();
    expect(found).toContain(targetPeerId);
    // Routing is only useful if what comes back can be dialed.
    const connection = await seeker.dial(found!);
    await connection.close().catch(() => {});
  });

  // The honest half of the feature: a DHT with no bootstrap peer knows nobody.
  it("finds nothing without a bootstrap peer, however alive the target is", { timeout: 20_000 }, async () => {
    const target = track(createLibp2pPeerTransport({ dht: true }));
    const { baseUrl: targetUrl } = await target.listen(async function* () {});

    const seeker = track(createLibp2pPeerTransport({ dht: true }));
    await seeker.listen(async function* () {});

    await expect(
      seeker.findPeer!(peerIdOf(targetUrl), {
        signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
      }),
    ).resolves.toBeNull();
  });

  it("answers null for a peer nobody in the mesh knows", { timeout: 20_000 }, async () => {
    const bootstrap = track(createLibp2pPeerTransport({ dht: true }));
    const { baseUrl: bootstrapUrl } = await bootstrap.listen(async function* () {});
    const seeker = track(
      createLibp2pPeerTransport({ dht: true, bootstrapPeers: [bootstrapUrl] }),
    );
    await seeker.listen(async function* () {});

    const stranger = "12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg";
    await expect(
      seeker.findPeer!(stranger, { signal: AbortSignal.timeout(QUERY_TIMEOUT_MS) }),
    ).resolves.toBeNull();
  });

  it("starts anyway when every bootstrap peer is down", { timeout: 20_000 }, async () => {
    const transport = track(
      createLibp2pPeerTransport({
        dht: true,
        // Nothing is listening here; a dead seed must not block startup.
        bootstrapPeers: [
          "/ip4/127.0.0.1/tcp/1/p2p/12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEg",
        ],
      }),
    );

    const { baseUrl } = await transport.listen(async function* () {});

    expect(baseUrl).toContain("/p2p/");
  });

  it("still carries an execute stream with the dht on", { timeout: 20_000 }, async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: createFakeExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => CLOCK,
    });
    const listener = track(createLibp2pPeerTransport({ dht: true }));
    const dialer = track(createLibp2pPeerTransport({ dht: true }));

    const { baseUrl } = await listener.listen((envelope, options) =>
      node.handle(envelope, options),
    );
    const connection = await dialer.dial(baseUrl);

    const texts: string[] = [];
    for await (const event of connection.execute(await buildEnvelope("PING!"))) {
      if (event.type === "token") texts.push(event.text);
    }
    await connection.close();

    expect(texts).toEqual(["PONG!"]);
  });

  // The allowlist is the local trust boundary (ADR 0005); a peer the DHT
  // happens to name is still a stranger.
  it("keeps the peer allowlist in force over dht-discovered peers", { timeout: 20_000 }, async () => {
    const bootstrap = track(createLibp2pPeerTransport({ dht: true }));
    const { baseUrl: bootstrapUrl } = await bootstrap.listen(async function* () {});

    const target = track(
      createLibp2pPeerTransport({ dht: true, bootstrapPeers: [bootstrapUrl] }),
    );
    const { baseUrl: targetUrl } = await target.listen(async function* () {});

    // Allows the bootstrap node, so the DHT works, but not the target.
    const seeker = track(
      createLibp2pPeerTransport({
        dht: true,
        bootstrapPeers: [bootstrapUrl],
        allowedPeers: [bootstrapUrl],
      }),
    );
    await seeker.listen(async function* () {});

    const found = await findPeerEventually(seeker, peerIdOf(targetUrl));

    // Routing names the peer; the allowlist still refuses to talk to it.
    expect(found).not.toBeNull();
    await expect(seeker.dial(found!)).rejects.toThrow();
  });
});
