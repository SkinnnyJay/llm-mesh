import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  signCheckpointPushProof,
} from "@mesh/node-core";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type SignableEnvelope,
  type NodeCapabilities,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { createFakeExecutor } from "@mesh/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLibp2pPeerTransport,
  fetchCapabilitiesLibp2p,
  fetchCheckpointLibp2p,
  peerIdFromSeed,
  rehydrateCheckpointLibp2p,
  type Libp2pPeerTransport,
} from "../src/index.js";

const CLOCK = 1_000;
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const NODE_A_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const PUSHER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 171);
const NODE_B_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 201);
const SESSION_ID = "session_p1";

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

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function buildEnvelope(prompt: string): Promise<Envelope> {
  const senderIdentity = await createIdentityFromSeed(CLIENT_SEED);
  const policy = { localOnly: false };
  const base: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "msg_p1",
    sender: await senderIdentity.getNodeId(),
    senderPublicKey: hex(await senderIdentity.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: CLOCK,
    expiresAtMs: CLOCK + 60_000,
    nonce: "nonce_msg_p1",
    sessionId: asSessionId(SESSION_ID),
    requestId: asRequestId("req_p1"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  const signature = await senderIdentity.sign(
    canonicalBytes(base),
  );
  return { ...base, signature: hex(signature) };
}

async function makeNode(
  seed: Uint8Array,
  options: { requireCheckpointProof?: boolean } = {},
) {
  return createInProcessNode({
    identity: await createIdentityFromSeed(seed),
    executor: createFakeExecutor(),
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => CLOCK,
    ...(options.requireCheckpointProof === true
      ? { requireCheckpointProof: true }
      : {}),
  });
}

describe("seed-derived peer identity", () => {
  it("advertises the same peer id after a stop and restart", async () => {
    const first = createLibp2pPeerTransport({ seed: NODE_A_SEED });
    const { baseUrl: before } = await first.listen(async function* () {});
    await first.close();

    const second = track(createLibp2pPeerTransport({ seed: NODE_A_SEED }));
    const { baseUrl: after } = await second.listen(async function* () {});

    const expected = await peerIdFromSeed(NODE_A_SEED);
    expect(before.split("/p2p/")[1]).toBe(expected);
    expect(after.split("/p2p/")[1]).toBe(expected);
  });

  it("gives a different peer id to a different seed", async () => {
    expect(await peerIdFromSeed(NODE_A_SEED)).not.toBe(
      await peerIdFromSeed(NODE_B_SEED),
    );
  });
});

describe("/mesh/1/capabilities", () => {
  const capabilities: NodeCapabilities = {
    protocol: "mesh/1",
    nodeId: "node_test123",
    executors: ["fake"],
    trustProfile: "owned",
  };

  it("returns the capabilities the node publishes", async () => {
    const listener = track(
      createLibp2pPeerTransport({ getCapabilities: () => capabilities }),
    );
    const dialer = track(createLibp2pPeerTransport());
    const { baseUrl } = await listener.listen(async function* () {});

    await expect(fetchCapabilitiesLibp2p(dialer, baseUrl)).resolves.toEqual(
      capabilities,
    );
  });

  it("fails with NOT_FOUND when the node publishes none", async () => {
    const listener = track(createLibp2pPeerTransport());
    const dialer = track(createLibp2pPeerTransport());
    const { baseUrl } = await listener.listen(async function* () {});

    await expect(fetchCapabilitiesLibp2p(dialer, baseUrl)).rejects.toThrow(
      /NOT_FOUND/,
    );
  });

  it("gives up on a node that accepts the stream and never answers", async () => {
    // Without a deadline this exchange waits forever, and a gateway probing
    // that peer holds the stream open for as long as it runs.
    const listener = track(
      createLibp2pPeerTransport({ getCapabilities: () => new Promise(() => {}) }),
    );
    const dialer = track(createLibp2pPeerTransport({ controlPlaneTimeoutMs: 200 }));
    const { baseUrl } = await listener.listen(async function* () {});

    await expect(fetchCapabilitiesLibp2p(dialer, baseUrl)).rejects.toThrow(
      /timed out/,
    );
  });
});

describe("checkpoint protocols", () => {
  it("carries a signed checkpoint from the executing node to a replacement", async () => {
    const nodeA = await makeNode(NODE_A_SEED);
    const nodeB = await makeNode(NODE_B_SEED);

    const listenerA = track(
      createLibp2pPeerTransport({
        seed: NODE_A_SEED,
        // These cases are about the protocol, not the door. An absent policy
        // now shuts the export route.
        checkpointExport: { mode: "open" },
        exportCheckpoint: (sessionId) =>
          nodeA.exportCheckpoint(asSessionId(sessionId)),
      }),
    );
    const listenerB = track(
      createLibp2pPeerTransport({
        seed: NODE_B_SEED,
        rehydrateCheckpoint: (checkpoint) => nodeB.rehydrateCheckpoint(checkpoint),
      }),
    );
    const dialer = track(createLibp2pPeerTransport());

    const { baseUrl: addressA } = await listenerA.listen((envelope, options) =>
      nodeA.handle(envelope, options),
    );
    const { baseUrl: addressB } = await listenerB.listen(async function* () {});

    const connection = await dialer.dial(addressA);
    for await (const _event of connection.execute(await buildEnvelope("PING!"))) {
      // drain so node A finishes the session and checkpoints it
    }
    await connection.close();

    const checkpoint = await fetchCheckpointLibp2p(dialer, addressA, SESSION_ID);
    expect(checkpoint).toMatchObject({
      sessionId: SESSION_ID,
      version: 1,
      recentMessages: [
        { role: "user", text: "PING!" },
        { role: "assistant", text: "PONG!" },
      ],
    });

    await expect(
      rehydrateCheckpointLibp2p(dialer, addressB, checkpoint!),
    ).resolves.toEqual({ ok: true, value: undefined });
    expect(nodeB.exportCheckpoint(asSessionId(SESSION_ID))).toEqual(checkpoint);
  });

  it("carries a push proof over the real transport, and refuses a push without one", async () => {
    // The HTTP half of this seam was where the proof got dropped between the
    // transport hook and the node. The libp2p half had only a contract test,
    // which does not run a node behind it — so it is asserted here against a
    // real dial, a real stream, and a node that demands the proof.
    const nodeA = await makeNode(NODE_A_SEED);
    const nodeB = await makeNode(NODE_B_SEED, { requireCheckpointProof: true });

    const listenerB = track(
      createLibp2pPeerTransport({
        seed: NODE_B_SEED,
        rehydrateCheckpoint: (checkpoint, proof) =>
          nodeB.rehydrateCheckpoint(checkpoint, proof),
      }),
    );
    const dialer = track(createLibp2pPeerTransport());
    const { baseUrl: addressB } = await listenerB.listen(async function* () {});

    for await (const _event of nodeA.handle(await buildEnvelope("PING!"))) {
      // drain so node A checkpoints the session
    }
    const checkpoint = nodeA.exportCheckpoint(asSessionId(SESSION_ID))!;
    expect(checkpoint).not.toBeNull();

    await expect(
      rehydrateCheckpointLibp2p(dialer, addressB, checkpoint),
    ).resolves.toMatchObject({ ok: false });

    // The pusher is the dialing node, not the checkpoint's author — the shape
    // a gateway actually uses when it hands on a dead worker's session.
    const pusher = await createIdentityFromSeed(PUSHER_SEED);
    const proof = await signCheckpointPushProof(pusher, checkpoint, {
      nonce: "nonce_libp2p",
      now: CLOCK,
    });

    await expect(
      rehydrateCheckpointLibp2p(dialer, addressB, checkpoint, proof),
    ).resolves.toEqual({ ok: true, value: undefined });
    expect(nodeB.exportCheckpoint(asSessionId(SESSION_ID))).toEqual(checkpoint);
  });

  it("reports null for a session the peer has no checkpoint for", async () => {
    const listener = track(
      createLibp2pPeerTransport({
        checkpointExport: { mode: "open" },
        exportCheckpoint: () => null,
      }),
    );
    const dialer = track(createLibp2pPeerTransport());
    const { baseUrl } = await listener.listen(async function* () {});

    await expect(
      fetchCheckpointLibp2p(dialer, baseUrl, "session_missing"),
    ).resolves.toBeNull();
  });

  // The libp2p link is encrypted, not authorized: any peer that can dial may
  // ask for a session transcript unless the export is guarded.
  it("serves a guarded export only to the matching shared secret", async () => {
    const nodeA = await makeNode(NODE_A_SEED);
    const listener = track(
      createLibp2pPeerTransport({
        seed: NODE_A_SEED,
        checkpointExport: { mode: "token", token: "s3cret" },
        exportCheckpoint: (sessionId) =>
          nodeA.exportCheckpoint(asSessionId(sessionId)),
      }),
    );
    const dialer = track(createLibp2pPeerTransport());
    const { baseUrl } = await listener.listen((envelope, options) =>
      nodeA.handle(envelope, options),
    );

    const connection = await dialer.dial(baseUrl);
    for await (const _event of connection.execute(await buildEnvelope("PING!"))) {
      // drain so node A checkpoints the session
    }
    await connection.close();

    await expect(
      fetchCheckpointLibp2p(dialer, baseUrl, SESSION_ID, { token: "s3cret" }),
    ).resolves.toMatchObject({ sessionId: SESSION_ID });
    await expect(
      fetchCheckpointLibp2p(dialer, baseUrl, SESSION_ID, { token: "guess" }),
    ).rejects.toThrow(/POLICY_DENY/);
    await expect(
      fetchCheckpointLibp2p(dialer, baseUrl, SESSION_ID),
    ).rejects.toThrow(/POLICY_DENY/);
  });

  it("refuses a closed export even to a caller with a secret", async () => {
    const listener = track(
      createLibp2pPeerTransport({
        checkpointExport: { mode: "closed" },
        exportCheckpoint: () => {
          throw new Error("export must not be reached");
        },
      }),
    );
    const dialer = track(createLibp2pPeerTransport());
    const { baseUrl } = await listener.listen(async function* () {});

    await expect(
      fetchCheckpointLibp2p(dialer, baseUrl, SESSION_ID, { token: "s3cret" }),
    ).rejects.toThrow(/POLICY_DENY/);
  });

  it("surfaces the node's rejection instead of accepting a bad checkpoint", async () => {
    const nodeA = await makeNode(NODE_A_SEED);
    const nodeB = await makeNode(NODE_B_SEED);
    const listenerA = track(
      createLibp2pPeerTransport({
        checkpointExport: { mode: "open" },
        exportCheckpoint: (sessionId) =>
          nodeA.exportCheckpoint(asSessionId(sessionId)),
      }),
    );
    const listenerB = track(
      createLibp2pPeerTransport({
        rehydrateCheckpoint: (checkpoint) => nodeB.rehydrateCheckpoint(checkpoint),
      }),
    );
    const dialer = track(createLibp2pPeerTransport());

    const { baseUrl: addressA } = await listenerA.listen((envelope, options) =>
      nodeA.handle(envelope, options),
    );
    const { baseUrl: addressB } = await listenerB.listen(async function* () {});

    const connection = await dialer.dial(addressA);
    for await (const _event of connection.execute(await buildEnvelope("PING!"))) {
      // drain
    }
    await connection.close();

    const checkpoint = (await fetchCheckpointLibp2p(dialer, addressA, SESSION_ID))!;
    const tampered = {
      ...checkpoint,
      recentMessages: [{ role: "assistant" as const, text: "forged" }],
    };

    await expect(
      rehydrateCheckpointLibp2p(dialer, addressB, tampered),
    ).resolves.toMatchObject({ ok: false, error: { code: "INVALID_SIGNATURE" } });
  });
});

describe("libp2p host lifecycle", () => {
  it("refuses to dial after close instead of building a second host", async () => {
    const transport = createLibp2pPeerTransport();
    await transport.listen(async function* () {});
    await transport.close();

    // "Closed" has to be distinguishable from "not started yet". If both are a
    // null handle, this dial silently builds a fresh host with no protocol
    // handlers that nothing will ever stop.
    await expect(transport.dial("/ip4/127.0.0.1/tcp/1/p2p/12D3KooWTest")).rejects.toThrow(
      /closed/,
    );
  });
});
