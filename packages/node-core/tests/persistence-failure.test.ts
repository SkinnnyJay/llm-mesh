import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function envelopeFrom(
  sender: IdentityProvider,
  messageId: string,
): Promise<Envelope> {
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId,
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 61_000,
    nonce: `nonce_${messageId}`,
    sessionId: asSessionId("session_persist"),
    requestId: asRequestId("request_persist"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "hello", policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

const executor: Executor = {
  async *execute(request) {
    yield { requestId: request.requestId, sequence: 0, type: "accepted" };
    yield { requestId: request.requestId, sequence: 1, type: "token", text: "answer" };
    yield { requestId: request.requestId, sequence: 2, type: "completed" };
  },
};

function refusingStore() {
  const inner = createMemorySessionStore();
  return {
    ...inner,
    put: async () => ({
      ok: false as const,
      error: { code: MeshErrorCode.Conflict, message: "disk is on fire" },
    }),
  };
}

async function collect(source: AsyncIterable<ExecutionEvent>) {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

describe("a turn whose durable write failed", () => {
  it("reports the failure to the client", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: refusingStore(),
      clock: () => 1_000,
    });
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const events = await collect(node.handle(await envelopeFrom(client, "m1")));

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.Conflict },
    });
  });

  it("does not come back as a success when the client resumes", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: refusingStore(),
      clock: () => 1_000,
    });
    const client = await createIdentityFromSeed(CLIENT_SEED);

    await collect(node.handle(await envelopeFrom(client, "m1")));
    const resumed = await collect(
      node.handle(await envelopeFrom(client, "m1"), { resumeFromSequence: 0 }),
    );

    const looksSuccessful =
      resumed.some((event) => event.type === "completed") &&
      !resumed.some((event) => event.type === "failed");
    expect(looksSuccessful).toBe(false);
  });

  it("still caches a turn that did persist, so resume keeps working", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });
    const client = await createIdentityFromSeed(CLIENT_SEED);

    await collect(node.handle(await envelopeFrom(client, "m1")));
    const resumed = await collect(
      node.handle(await envelopeFrom(client, "m1"), { resumeFromSequence: 0 }),
    );

    expect(resumed.some((event) => event.type === "completed")).toBe(true);
    expect(resumed.some((event) => event.type === "failed")).toBe(false);
  });
});
