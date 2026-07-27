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
import { describe, expect, it } from "vitest";
import { createFakeExecutor } from "../src/fake-executor.js";
import { createInProcessTransport } from "../src/in-process-transport.js";

async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

const CLOCK = 1_000;
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);

async function buildEnvelope(
  prompt: string,
  requestId = "req_t1",
  messageId = "msg_t1",
): Promise<Envelope> {
  const senderIdentity = await createIdentityFromSeed(CLIENT_SEED);
  const sender = await senderIdentity.getNodeId();
  const pk = await senderIdentity.getPublicKey();
  const policy = { localOnly: false };
  const base: Envelope = {
    protocol: "mesh/1",
    messageId,
    sender,
    senderPublicKey: hex(pk),
    payloadType: "chat",
    issuedAtMs: CLOCK,
    expiresAtMs: CLOCK + 60_000,
    nonce: `nonce_${messageId}`,
    sessionId: asSessionId("session_t1"),
    requestId: asRequestId(requestId),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
    signature: "placeholder",
  };
  const sig = await senderIdentity.sign(canonicalBytes(buildSignableEnvelope(base)));
  return { ...base, signature: hex(sig) };
}

async function makeNode() {
  const nodeIdentity = await createIdentityFromSeed(NODE_SEED);
  return createInProcessNode({
    identity: nodeIdentity,
    executor: createFakeExecutor(),
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => CLOCK,
  });
}

describe("createInProcessTransport", () => {
  it("listen returns baseUrl 'inprocess://local'", async () => {
    const transport = createInProcessTransport();
    const { baseUrl } = await transport.listen(async function* () {});
    expect(baseUrl).toBe("inprocess://local");
    await transport.close();
  });

  it("dial throws for unknown baseUrl", async () => {
    const transport = createInProcessTransport();
    await transport.listen(async function* () {});
    await expect(transport.dial("http://unknown")).rejects.toThrow();
    await transport.close();
  });

  it("routes PING! through transport and receives PONG!", async () => {
    const node = await makeNode();
    const transport = createInProcessTransport();
    const { baseUrl } = await transport.listen((env, opts) => node.handle(env, opts));
    const conn = await transport.dial(baseUrl);

    const envelope = await buildEnvelope("PING!");
    const events = await collect(conn.execute(envelope));

    expect(events).toMatchObject([
      { requestId: asRequestId("req_t1"), sequence: 0, type: "accepted" },
      { requestId: asRequestId("req_t1"), sequence: 1, type: "token", text: "PONG!" },
      { requestId: asRequestId("req_t1"), sequence: 2, type: "completed" },
      { requestId: asRequestId("req_t1"), sequence: 3, type: "checkpoint" },
    ]);

    await conn.close();
    await transport.close();
  });

  it("resume: second execute with resumeFromSequence skips earlier events", async () => {
    const node = await makeNode();
    const transport = createInProcessTransport();
    const { baseUrl } = await transport.listen((env, opts) => node.handle(env, opts));
    const conn = await transport.dial(baseUrl);

    const envelope = await buildEnvelope("hello mesh world");

    // First full execution
    const first = await collect(conn.execute(envelope));
    expect(first).toHaveLength(6); // accepted + 3 tokens + completed + checkpoint

    // Resume from sequence 1 → skip accepted (seq 0) and first token (seq 1)
    const resumed = await collect(conn.execute(envelope, { resumeFromSequence: 1 }));
    expect(resumed).toEqual([
      { requestId: envelope.requestId, sequence: 2, type: "token", text: " mesh" },
      { requestId: envelope.requestId, sequence: 3, type: "token", text: " world" },
      { requestId: envelope.requestId, sequence: 4, type: "completed" },
    ]);

    await conn.close();
    await transport.close();
  });
});
