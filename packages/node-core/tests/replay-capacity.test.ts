import { asRequestId, asSessionId, MeshErrorCode } from "@mesh/domain";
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
import { createInProcessNode, createMemoryReplayMemory, type Executor } from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const CAPACITY = 3;

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function envelopeFrom(sender: IdentityProvider, messageId: string): Promise<Envelope> {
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
    sessionId: asSessionId(`session_${messageId}`),
    requestId: asRequestId(`req_${messageId}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "hello", policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

async function collect(source: AsyncIterable<ExecutionEvent>) {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function failureCode(events: ExecutionEvent[]): string | undefined {
  const failed = events.find((event) => event.type === "failed");
  return failed?.type === "failed" ? failed.error.code : undefined;
}

describe("a full replay memory", () => {
  it("refuses new envelopes and never lets a spent one run again", async () => {
    let runs = 0;
    const executor: Executor = {
      async *execute(request) {
        runs += 1;
        yield { requestId: request.requestId, sequence: 0, type: "accepted" };
        yield { requestId: request.requestId, sequence: 1, type: "completed" };
      },
    };
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor,
      replayMemory: createMemoryReplayMemory({ maxEntries: CAPACITY }),
      sessionStore: createMemorySessionStore(),
      maxRequestsPerMinutePerSender: 0,
      clock: () => 1_000,
    });

    const victim = await envelopeFrom(
      await createIdentityFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 101)),
      "msg_victim",
    );
    await collect(node.handle(victim));

    for (let i = 0; i < CAPACITY * 2; i++) {
      const stranger = await createIdentityFromSeed(
        Uint8Array.from({ length: 32 }, (_, j) => (j === 0 ? i + 1 : 9)),
      );
      await collect(node.handle(await envelopeFrom(stranger, `msg_flood_${i}`)));
    }
    const runsBeforeReplay = runs;

    const replayed = await collect(node.handle(victim));

    expect(failureCode(replayed)).toBe(MeshErrorCode.Replay);
    expect(runs).toBe(runsBeforeReplay);
    expect(runs).toBe(CAPACITY);
  });

  it("answers a refused newcomer with RESOURCE_EXCEEDED", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: {
        async *execute(request) {
          yield { requestId: request.requestId, sequence: 0, type: "completed" };
        },
      },
      replayMemory: createMemoryReplayMemory({ maxEntries: 1 }),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });
    const sender = await createIdentityFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 101));
    await collect(node.handle(await envelopeFrom(sender, "msg_first")));

    const refused = await collect(node.handle(await envelopeFrom(sender, "msg_second")));

    expect(failureCode(refused)).toBe(MeshErrorCode.ResourceExceeded);
  });
});
