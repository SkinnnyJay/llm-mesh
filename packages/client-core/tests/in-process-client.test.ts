import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "@mesh/node-core";
import {
  canonicalBytes,
  computePolicyDigest,
  MAX_ENVELOPE_LIFETIME_MS,
  type Envelope,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  createInProcessClient,
  createMemoryClientJournal,
} from "../src/index.js";

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) {
    values.push(value);
  }
  return values;
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function createWordExecutor(): Executor {
  return {
    async *execute(request) {
      const words = request.prompt.split(/\s+/).filter(Boolean);
      yield { requestId: request.requestId, sequence: 0, type: "accepted" as const };
      for (const [index, word] of words.entries()) {
        yield {
          requestId: request.requestId,
          sequence: index + 1,
          type: "token" as const,
          text: index === 0 ? word : ` ${word}`,
        };
      }
      yield {
        requestId: request.requestId,
        sequence: words.length + 1,
        type: "completed" as const,
      };
    },
  };
}

async function createSignedEnvelope(
  prompt: string,
  sessionId = asSessionId("session_1"),
): Promise<Envelope> {
  const identity = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 1),
  );
  const sender = await identity.getNodeId();
  const senderPublicKey = await identity.getPublicKey();
  const policy = { localOnly: false };
  const envelopeWithoutSignature: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "message_resume",
    sender,
    senderPublicKey: bytesToHex(senderPublicKey),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    nonce: "nonce_resume",
    sessionId,
    requestId: asRequestId("request_resume"),
    policyDigest: await computePolicyDigest(policy),
    payload: {
      prompt,
      policy,
    },
  };
  const signature = await identity.sign(
    canonicalBytes(envelopeWithoutSignature),
  );

  return {
    ...envelopeWithoutSignature,
    signature: bytesToHex(signature),
  };
}

describe("createInProcessClient", () => {
  it("tracks the last acked sequence for a completed chat", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const clientIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    );
    const journal = createMemoryClientJournal();
    const client = createInProcessClient({
      identity: clientIdentity,
      journal,
      node: createInProcessNode({
        identity: nodeIdentity,
        executor: createWordExecutor(),
        replayMemory: createMemoryReplayMemory(),
        sessionStore: createMemorySessionStore(),
        clock: () => 1_000,
      }),
      sessionId: asSessionId("session_1"),
      clock: () => 1_000,
    });

    await expect(collect(client.chat("hello mesh"))).resolves.toMatchObject([
      { requestId: asRequestId("request_1"), sequence: 0, type: "accepted" },
      { requestId: asRequestId("request_1"), sequence: 1, type: "token", text: "hello" },
      { requestId: asRequestId("request_1"), sequence: 2, type: "token", text: " mesh" },
      { requestId: asRequestId("request_1"), sequence: 3, type: "completed" },
      { requestId: asRequestId("request_1"), sequence: 4, type: "checkpoint" },
    ]);

    await expect(journal.get(asSessionId("session_1"))).resolves.toMatchObject({
      sessionId: asSessionId("session_1"),
      lastAckedSequence: 4,
      pending: null,
    });
  });

  it("journals the signed checkpoint the node issued, ready for failover", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const clientIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    );
    const journal = createMemoryClientJournal();
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });
    const client = createInProcessClient({
      identity: clientIdentity,
      journal,
      node,
      sessionId: asSessionId("session_ckpt"),
      clock: () => 1_000,
    });

    await collect(client.chat("hello mesh"));

    const record = await journal.get(asSessionId("session_ckpt"));
    expect(record?.lastCheckpoint).toEqual(node.exportCheckpoint(asSessionId("session_ckpt")));
    expect(record?.lastCheckpoint).toMatchObject({
      sessionId: "session_ckpt",
      version: 1,
      recentMessages: [
        { role: "user", text: "hello mesh" },
        { role: "assistant", text: "hello mesh" },
      ],
      issuerNodeId: await nodeIdentity.getNodeId(),
    });
  });

  it("leaves lastCheckpoint null while a chat is still streaming", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const clientIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    );
    const journal = createMemoryClientJournal();
    const client = createInProcessClient({
      identity: clientIdentity,
      journal,
      node: createInProcessNode({
        identity: nodeIdentity,
        executor: createWordExecutor(),
        replayMemory: createMemoryReplayMemory(),
        sessionStore: createMemorySessionStore(),
        clock: () => 1_000,
      }),
      sessionId: asSessionId("session_partial"),
      clock: () => 1_000,
    });

    const events = client.chat("hello mesh")[Symbol.asyncIterator]();
    await events.next();

    await expect(journal.get(asSessionId("session_partial"))).resolves.toMatchObject({
      lastAckedSequence: 0,
      lastCheckpoint: null,
    });
    await events.return?.(undefined);
  });

  it("resumes from the journal cursor without re-delivering acked sequences", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const clientIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    );
    const sessionId = asSessionId("session_resume");
    const journal = createMemoryClientJournal();
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });
    const pendingEnvelope = await createSignedEnvelope("alpha beta gamma", sessionId);

    await collect(node.handle(pendingEnvelope));
    await journal.put({
      sessionId,
      lastAckedSequence: 1,
      pending: { envelope: pendingEnvelope, prompt: "alpha beta gamma" },
    });

    const client = createInProcessClient({
      identity: clientIdentity,
      journal,
      node,
      sessionId,
      clock: () => 1_000,
    });

    await expect(collect(client.chat("alpha beta gamma"))).resolves.toEqual([
      {
        requestId: asRequestId("request_resume"),
        sequence: 2,
        type: "token",
        text: " beta",
      },
      {
        requestId: asRequestId("request_resume"),
        sequence: 3,
        type: "token",
        text: " gamma",
      },
      {
        requestId: asRequestId("request_resume"),
        sequence: 4,
        type: "completed",
      },
    ]);
  });
});

describe("createInProcessClient pending guard", () => {
  it("refuses a second prompt while a request is still in flight", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const clientIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    );
    const sessionId = asSessionId("session_pending_guard");
    const journal = createMemoryClientJournal();
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });
    const pendingEnvelope = await createSignedEnvelope("first prompt", sessionId);

    await journal.put({
      sessionId,
      lastAckedSequence: 0,
      pending: { envelope: pendingEnvelope, prompt: "first prompt" },
    });

    const client = createInProcessClient({
      identity: clientIdentity,
      journal,
      node,
      sessionId,
      clock: () => 1_000,
    });

    await expect(collect(client.chat("a different prompt"))).rejects.toThrow(
      /already has a pending request/,
    );
  });
});

describe("envelope lifetime", () => {
  async function clientWith(expiresInMs: number) {
    const identity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    );
    return createInProcessClient({
      identity,
      journal: createMemoryClientJournal(),
      node: createInProcessNode({
        identity,
        executor: createWordExecutor(),
        replayMemory: createMemoryReplayMemory(),
        sessionStore: createMemorySessionStore(),
      }),
      expiresInMs,
    });
  }

  it("refuses a lifetime that every node would refuse", async () => {
    // Otherwise every request comes back POLICY_DENY with no hint why.
    await expect(clientWith(MAX_ENVELOPE_LIFETIME_MS + 1)).rejects.toThrow(
      "expiresInMs must be an integer",
    );
    await expect(clientWith(0)).rejects.toThrow("expiresInMs must be an integer");
  });

  it("accepts the maximum lifetime", async () => {
    await expect(clientWith(MAX_ENVELOPE_LIFETIME_MS)).resolves.toBeDefined();
  });
});
