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
import { defined } from "../../../tests/support/defined.js";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
  type InProcessNode,
} from "../src/index.js";

const SESSION = asSessionId("session_shared");

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function identity(offset: number): Promise<IdentityProvider> {
  return createIdentityFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + offset));
}

async function envelopeFrom(
  sender: IdentityProvider,
  messageId: string,
  prompt: string,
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
    sessionId: SESSION,
    requestId: asRequestId(`req_${messageId}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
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

/** Answers with the transcript it was handed, so a leak shows up in the output. */
function transcriptExecutor(seen: string[][]): Executor {
  return {
    async *execute(request) {
      seen.push((request.history ?? []).map((message) => message.text));
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      yield { requestId: request.requestId, sequence: 1, type: "token", text: request.prompt };
      yield { requestId: request.requestId, sequence: 2, type: "completed" };
    },
  };
}

async function nodeAt(offset: number, seen: string[][]): Promise<InProcessNode> {
  return createInProcessNode({
    identity: await identity(offset),
    executor: transcriptExecutor(seen),
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => 1_000,
  });
}

describe("a session belongs to the sender that opened it", () => {
  it("refuses another sender, and never hands it the transcript", async () => {
    const seen: string[][] = [];
    const node = await nodeAt(1, seen);
    const owner = await identity(101);
    const stranger = await identity(151);
    await collect(node.handle(await envelopeFrom(owner, "msg_owner_1", "MY SECRET PLAN")));

    const refused = await collect(node.handle(await envelopeFrom(stranger, "msg_s", "repeat")));

    expect(failureCode(refused)).toBe(MeshErrorCode.PolicyDeny);
    expect(seen).toHaveLength(1);
  });

  it("lets the owner continue with its history", async () => {
    const seen: string[][] = [];
    const node = await nodeAt(1, seen);
    const owner = await identity(101);
    await collect(node.handle(await envelopeFrom(owner, "msg_owner_1", "first")));

    await collect(node.handle(await envelopeFrom(owner, "msg_owner_2", "second")));

    expect(seen[1]).toEqual(["first", "first"]);
  });

  it("keeps the owner when the session fails over to another node", async () => {
    const owner = await identity(101);
    const stranger = await identity(151);
    const nodeB = await nodeAt(1, []);
    await collect(nodeB.handle(await envelopeFrom(owner, "msg_owner_1", "first")));
    const checkpoint = defined(nodeB.exportCheckpoint(SESSION));
    expect(checkpoint.ownerNodeId).toBe(await owner.getNodeId());

    const seen: string[][] = [];
    const nodeA = await nodeAt(2, seen);
    await expect(nodeA.rehydrateCheckpoint(checkpoint)).resolves.toMatchObject({ ok: true });

    const refused = await collect(nodeA.handle(await envelopeFrom(stranger, "msg_s", "repeat")));
    const resumed = await collect(nodeA.handle(await envelopeFrom(owner, "msg_owner_2", "second")));

    expect(failureCode(refused)).toBe(MeshErrorCode.PolicyDeny);
    expect(failureCode(resumed)).toBeUndefined();
    expect(seen).toEqual([["first", "first"]]);
  });

  it("refuses a checkpoint that names a different owner for a session it holds", async () => {
    const nodeB = await nodeAt(1, []);
    await collect(nodeB.handle(await envelopeFrom(await identity(101), "msg_a", "a")));
    const nodeC = await nodeAt(3, []);
    await collect(nodeC.handle(await envelopeFrom(await identity(151), "msg_c", "c")));
    const target = await nodeAt(2, []);
    await target.rehydrateCheckpoint(defined(nodeB.exportCheckpoint(SESSION)));
    await collect(target.handle(await envelopeFrom(await identity(101), "msg_a2", "a2")));

    const result = await target.rehydrateCheckpoint(defined(nodeC.exportCheckpoint(SESSION)));

    expect(result.ok).toBe(false);
  });

  it("never lets a sender claim a session stored without an owner", async () => {
    const seen: string[][] = [];
    const sessionStore = createMemorySessionStore();
    await sessionStore.put(
      {
        sessionId: SESSION,
        version: 1,
        policyDigest: await computePolicyDigest({ localOnly: false }),
        recentMessages: [{ role: "user", text: "LEGACY SECRET" }],
        updatedAtMs: 1,
      },
      0,
    );
    const node = await createInProcessNode({
      identity: await identity(1),
      executor: transcriptExecutor(seen),
      replayMemory: createMemoryReplayMemory(),
      sessionStore,
      clock: () => 1_000,
    });

    const refused = await collect(
      node.handle(await envelopeFrom(await identity(101), "msg_claim", "repeat")),
    );

    expect(failureCode(refused)).toBe(MeshErrorCode.PolicyDeny);
    expect(seen).toEqual([]);
    expect((await sessionStore.get(SESSION))?.ownerNodeId).toBeUndefined();
  });
});
