import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { multicodec as DCUTR_CODEC } from "@libp2p/dcutr";
import { tcp } from "@libp2p/tcp";
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { createInProcessNode, createMemoryReplayMemory } from "@mesh/node-core";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { createFakeExecutor } from "@mesh/testing";
import { multiaddr } from "@multiformats/multiaddr";
import { createLibp2p } from "libp2p";
import { afterEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { createLibp2pPeerTransport, type Libp2pPeerTransport } from "../src/index.js";

const AUTONAT_CODEC = "/libp2p/autonat/1.0.0";

const CLOCK = 1_000;
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);

const open: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (open.length > 0) {
    await defined(open.pop()).close();
  }
});

function track(transport: Libp2pPeerTransport): Libp2pPeerTransport {
  open.push(transport);
  return transport;
}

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

async function buildEnvelope(prompt: string): Promise<Envelope> {
  const senderIdentity = await createIdentityFromSeed(CLIENT_SEED);
  const policy = { localOnly: false };
  const base: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "msg_nat1",
    sender: await senderIdentity.getNodeId(),
    senderPublicKey: Buffer.from(await senderIdentity.getPublicKey()).toString("hex"),
    payloadType: "chat",
    issuedAtMs: CLOCK,
    expiresAtMs: CLOCK + 60_000,
    nonce: "nonce_msg_nat1",
    sessionId: asSessionId("session_nat1"),
    requestId: asRequestId("req_nat1"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  const signature = await senderIdentity.sign(canonicalBytes(base));
  return { ...base, signature: Buffer.from(signature).toString("hex") };
}

describe("AutoNAT + DCUtR", () => {
  it("answers neither protocol by default", async () => {
    const transport = track(createLibp2pPeerTransport());
    const { baseUrl } = await transport.listen(async function* () {});

    await expect(answers(baseUrl, AUTONAT_CODEC)).resolves.toBe(false);
    await expect(answers(baseUrl, DCUTR_CODEC)).resolves.toBe(false);
  });

  it("answers autonat probes once autoNat is enabled", async () => {
    const transport = track(createLibp2pPeerTransport({ autoNat: true }));
    const { baseUrl } = await transport.listen(async function* () {});

    await expect(answers(baseUrl, AUTONAT_CODEC)).resolves.toBe(true);
    await expect(answers(baseUrl, DCUTR_CODEC)).resolves.toBe(false);
  });

  it("answers hole-punch coordination once dcutr is enabled", async () => {
    const transport = track(createLibp2pPeerTransport({ dcutr: true }));
    const { baseUrl } = await transport.listen(async function* () {});

    await expect(answers(baseUrl, DCUTR_CODEC)).resolves.toBe(true);
    await expect(answers(baseUrl, AUTONAT_CODEC)).resolves.toBe(false);
  });

  it("speaks identify when only the nat services are enabled", async () => {
    const transport = track(createLibp2pPeerTransport({ autoNat: true, dcutr: true }));
    const { baseUrl } = await transport.listen(async function* () {});

    await expect(answers(baseUrl, "/ipfs/id/1.0.0")).resolves.toBe(true);
  });

  it("still carries an execute stream with autonat, dcutr, and relay on", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: createFakeExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => CLOCK,
    });
    const listener = track(createLibp2pPeerTransport({ autoNat: true, dcutr: true, relay: true }));
    const dialer = track(createLibp2pPeerTransport({ autoNat: true, dcutr: true, relay: true }));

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
});
