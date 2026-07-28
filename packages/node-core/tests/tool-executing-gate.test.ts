import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  buildSignableEnvelope,
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "../src/index.js";

// Fixed clock: envelopes are valid between 1_000 and 2_000.
const CLOCK = (): number => 1_000;

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function createWordExecutor(): Executor {
  return {
    async *execute(request) {
      yield { requestId: request.requestId, sequence: 0, type: "accepted" as const };
      yield { requestId: request.requestId, sequence: 1, type: "token" as const, text: "ok" };
      yield { requestId: request.requestId, sequence: 2, type: "completed" as const };
    },
  };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

/** Create a signed envelope from a specific seed identity. */
async function signedEnvelope(options: {
  senderSeed: Uint8Array;
  sessionId?: string;
  messageId?: string;
  requestId?: string;
}): Promise<Envelope> {
  const senderIdentity = await createIdentityFromSeed(options.senderSeed);
  const sender = await senderIdentity.getNodeId();
  const senderPublicKey = await senderIdentity.getPublicKey();
  const policy = { localOnly: false };
  const sessionId = asSessionId(options.sessionId ?? "session_tool_1");
  const requestId = asRequestId(options.requestId ?? "request_tool_1");
  const base: Envelope = {
    protocol: "mesh/1",
    messageId: options.messageId ?? "msg_tool_1",
    sender,
    senderPublicKey: bytesToHex(senderPublicKey),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    nonce: "nonce_tool_1",
    sessionId,
    requestId,
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "hello", policy },
    signature: "placeholder",
  };
  const sig = await senderIdentity.sign(canonicalBytes(buildSignableEnvelope(base)));
  return { ...base, signature: bytesToHex(sig) };
}

// Seed for the node (receiver).
const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 200);
// Seed for an external caller (different identity).
const EXTERNAL_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

describe("D0 tool-executing gate", () => {
  it("denies external sender when toolExecutingExecutor=true and no escape hatch", async () => {
    const nodeIdentity = await createIdentityFromSeed(NODE_SEED);
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: CLOCK,
      toolExecutingExecutor: true,
      allowCliAgentPublic: false,
    });

    // Envelope is signed by EXTERNAL (not the node itself).
    const envelope = await signedEnvelope({ senderSeed: EXTERNAL_SEED });

    const events = await collect(node.handle(envelope));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "failed",
      error: {
        code: MeshErrorCode.PolicyDeny,
        message: "tool-executing executor requires owned caller",
      },
    });
  });

  it("allows local sender (node signs its own envelope) when toolExecutingExecutor=true", async () => {
    const nodeIdentity = await createIdentityFromSeed(NODE_SEED);
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: CLOCK,
      toolExecutingExecutor: true,
      allowCliAgentPublic: false,
    });

    // Envelope signed by the node's own identity.
    const localEnvelope = await signedEnvelope({ senderSeed: NODE_SEED });

    const events = await collect(node.handle(localEnvelope));
    expect(events.some((e) => e.type === "completed")).toBe(true);
  });

  it("allows external sender when allowCliAgentPublic=true", async () => {
    const nodeIdentity = await createIdentityFromSeed(NODE_SEED);
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: CLOCK,
      toolExecutingExecutor: true,
      allowCliAgentPublic: true,
    });

    const externalEnvelope = await signedEnvelope({ senderSeed: EXTERNAL_SEED });

    const events = await collect(node.handle(externalEnvelope));
    // Gate bypassed → execution runs normally.
    expect(events.some((e) => e.type === "completed")).toBe(true);
  });

  it("allows external sender when toolExecutingExecutor is not set (fake/ollama executors)", async () => {
    const nodeIdentity = await createIdentityFromSeed(NODE_SEED);
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: CLOCK,
      // toolExecutingExecutor not set → gate is off
    });

    const externalEnvelope = await signedEnvelope({
      senderSeed: EXTERNAL_SEED,
      messageId: "msg_no_gate",
      requestId: "request_no_gate",
    });

    const events = await collect(node.handle(externalEnvelope));
    expect(events.some((e) => e.type === "completed")).toBe(true);
  });
});
