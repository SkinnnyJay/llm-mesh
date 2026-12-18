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
const AUTHOR_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const STRANGER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 151);
const SHARED_REQUEST_ID = "request_shared";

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
    sessionId: asSessionId("session_resume"),
    requestId: asRequestId(SHARED_REQUEST_ID),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "secret", policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

function countingExecutor(): Executor {
  let runs = 0;
  return {
    async *execute(request) {
      runs += 1;
      const text = `run-${runs}`;
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      yield { requestId: request.requestId, sequence: 1, type: "token", text };
      yield { requestId: request.requestId, sequence: 2, type: "completed" };
    },
  };
}

async function collect(source: AsyncIterable<ExecutionEvent>) {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

describe("resume is bound to the sender whose output it is", () => {
  it("does not serve one sender's cached output to another", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: countingExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    const author = await createIdentityFromSeed(AUTHOR_SEED);
    const produced = await collect(node.handle(await envelopeFrom(author, "msg_author")));
    expect(produced.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "run-1",
    ]);

    const stranger = await createIdentityFromSeed(STRANGER_SEED);
    const replayed = await collect(
      node.handle(await envelopeFrom(stranger, "msg_stranger"), {
        resumeFromSequence: 0,
      }),
    );

    expect(replayed.some((event) => event.type === "token" && event.text === "run-1")).toBe(false);
  });

  it("still lets the original sender resume its own output", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: countingExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    const author = await createIdentityFromSeed(AUTHOR_SEED);
    await collect(node.handle(await envelopeFrom(author, "msg_one")));

    const resumed = await collect(
      node.handle(await envelopeFrom(author, "msg_one"), { resumeFromSequence: 0 }),
    );

    expect(resumed.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "run-1",
    ]);
    expect(
      resumed.some((event) => event.type === "failed" && event.error.code === MeshErrorCode.Replay),
    ).toBe(false);
  });

  it("rate-limits resumes, so a held envelope cannot pull output without bound", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: countingExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      maxRequestsPerMinutePerSender: 3,
      clock: () => 1_000,
    });
    const author = await createIdentityFromSeed(AUTHOR_SEED);
    const held = await envelopeFrom(author, "msg_held");
    await collect(node.handle(held));

    let served = 0;
    let refused = 0;
    for (let i = 0; i < 10; i++) {
      const events = await collect(node.handle(held, { resumeFromSequence: 0 }));
      if (events.some((event) => event.type === "token")) served += 1;
      if (
        events.some(
          (event) => event.type === "failed" && event.error.code === MeshErrorCode.ResourceExceeded,
        )
      ) {
        refused += 1;
      }
    }

    expect(served).toBe(2);
    expect(refused).toBe(8);
  });
});
