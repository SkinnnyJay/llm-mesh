/**
 * Continuation is re-sent chat history, not migrated executor state: the node
 * hands the executor the session's recent window so a rehydrated node answers
 * in the same conversation. See docs/research/research-03-continuation.md.
 */
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  buildSignableEnvelope,
  canonicalBytes,
  computePolicyDigest,
  SessionCheckpointSchema,
  type Envelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
  type ExecutorRequest,
} from "../src/index.js";

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

/** Answers with the prompt so the transcript is predictable, and records what it saw. */
function createRecordingExecutor(seen: ExecutorRequest[]): Executor {
  return {
    async *execute(request) {
      seen.push(request);
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      yield {
        requestId: request.requestId,
        sequence: 1,
        type: "token",
        text: `echo:${request.prompt}`,
      };
      yield { requestId: request.requestId, sequence: 2, type: "completed" };
    },
  };
}

async function nodeIdentity() {
  return createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 101),
  );
}

async function signedEnvelope(prompt: string, turn: number): Promise<Envelope> {
  const sender = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 1),
  );
  const policy = { localOnly: false };
  const unsigned: Envelope = {
    protocol: "mesh/1",
    messageId: `message_${turn}`,
    sender: await sender.getNodeId(),
    senderPublicKey: bytesToHex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    nonce: `nonce_${turn}`,
    sessionId: asSessionId("session_1"),
    requestId: asRequestId(`request_${turn}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
    signature: "placeholder",
  };
  const signature = await sender.sign(canonicalBytes(buildSignableEnvelope(unsigned)));
  return { ...unsigned, signature: bytesToHex(signature) };
}

describe("createInProcessNode chat history", () => {
  it("sends no history on the first turn of a session", async () => {
    const seen: ExecutorRequest[] = [];
    const node = createInProcessNode({
      identity: await nodeIdentity(),
      executor: createRecordingExecutor(seen),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await collect(node.handle(await signedEnvelope("first", 1)));

    expect(seen).toHaveLength(1);
    expect(seen[0]?.history ?? []).toEqual([]);
  });

  it("sends the stored recent window as history, without the turn being handled", async () => {
    const seen: ExecutorRequest[] = [];
    const node = createInProcessNode({
      identity: await nodeIdentity(),
      executor: createRecordingExecutor(seen),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await collect(node.handle(await signedEnvelope("first", 1)));
    await collect(node.handle(await signedEnvelope("second", 2)));

    expect(seen[1]?.prompt).toBe("second");
    expect(seen[1]?.history).toEqual([
      { role: "user", text: "first" },
      { role: "assistant", text: "echo:first" },
    ]);
  });

  it("continues the transcript on a fresh node that rehydrated a checkpoint", async () => {
    const identity = await nodeIdentity();
    const doomed = createInProcessNode({
      identity,
      executor: createRecordingExecutor([]),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });
    await collect(doomed.handle(await signedEnvelope("my cat is named Ada", 1)));
    const checkpoint = doomed.exportCheckpoint(asSessionId("session_1"));
    expect(checkpoint).not.toBeNull();

    const seen: ExecutorRequest[] = [];
    const successor = createInProcessNode({
      identity,
      executor: createRecordingExecutor(seen),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });
    await expect(successor.rehydrateCheckpoint(checkpoint!)).resolves.toMatchObject({
      ok: true,
    });

    await collect(successor.handle(await signedEnvelope("what is my cat called?", 2)));

    expect(seen[0]?.history).toEqual([
      { role: "user", text: "my cat is named Ada" },
      { role: "assistant", text: "echo:my cat is named Ada" },
    ]);
  });

  it("keeps the newest 32 complete turns in a portable history window", async () => {
    const seen: ExecutorRequest[] = [];
    const node = createInProcessNode({
      identity: await nodeIdentity(),
      executor: createRecordingExecutor(seen),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    for (let turn = 1; turn <= 33; turn += 1) {
      await collect(node.handle(await signedEnvelope(`turn-${turn}`, turn)));
    }

    const checkpoint = node.exportCheckpoint(asSessionId("session_1"));
    expect(checkpoint).not.toBeNull();
    expect(checkpoint?.recentMessages).toHaveLength(64);
    expect(checkpoint?.recentMessages[0]).toEqual({ role: "user", text: "turn-2" });
    expect(checkpoint?.recentMessages.at(-1)).toEqual({
      role: "assistant",
      text: "echo:turn-33",
    });
    expect(SessionCheckpointSchema.safeParse(checkpoint).success).toBe(true);
  });
});
