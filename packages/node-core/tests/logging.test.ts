/**
 * The node emits content-free operational events. These tests pin the event
 * names other tooling greps for and prove the prompt never reaches a log.
 */
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { createMemoryLogger } from "@mesh/logging";
import {
  buildSignableEnvelope,
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type PeerConnection,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "../src/index.js";

const SECRET_PROMPT = "the launch code is hunter2";

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

function createEchoExecutor(): Executor {
  return {
    async *execute(request) {
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      yield {
        requestId: request.requestId,
        sequence: 1,
        type: "token",
        text: request.prompt,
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

async function signedEnvelope(
  prompt: string,
  overrides: Partial<Envelope> = {},
): Promise<Envelope> {
  const sender = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 1),
  );
  const policy = { localOnly: false };
  const unsigned: Envelope = {
    protocol: "mesh/1",
    messageId: "message_1",
    sender: await sender.getNodeId(),
    senderPublicKey: bytesToHex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    nonce: "nonce_1",
    sessionId: asSessionId("session_1"),
    requestId: asRequestId("request_1"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
    signature: "placeholder",
    ...overrides,
  };
  const signature = await sender.sign(canonicalBytes(buildSignableEnvelope(unsigned)));
  return { ...unsigned, signature: bytesToHex(signature) };
}

describe("createInProcessNode logging", () => {
  it("emits request.admitted without the prompt text", async () => {
    const { logger, entries } = createMemoryLogger();
    const node = createInProcessNode({
      identity: await nodeIdentity(),
      executor: createEchoExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      logger,
    });

    await collect(node.handle(await signedEnvelope(SECRET_PROMPT)));

    const admitted = entries.find((entry) => entry.event === "request.admitted");
    expect(admitted?.meta).toMatchObject({
      requestId: "request_1",
      sessionId: "session_1",
    });
    expect(JSON.stringify(entries)).not.toContain("hunter2");
  });

  it("keeps the resent chat history out of the logs on a continued turn", async () => {
    const { logger, entries } = createMemoryLogger();
    const node = createInProcessNode({
      identity: await nodeIdentity(),
      executor: createEchoExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      logger,
    });

    await collect(node.handle(await signedEnvelope(SECRET_PROMPT)));
    await collect(
      node.handle(
        await signedEnvelope("harmless follow up", {
          messageId: "message_2",
          nonce: "nonce_2",
          requestId: asRequestId("request_2"),
        }),
      ),
    );

    expect(JSON.stringify(entries)).not.toContain("hunter2");
  });

  it("emits request.denied with the error code when admission fails", async () => {
    const { logger, entries } = createMemoryLogger();
    const node = createInProcessNode({
      identity: await nodeIdentity(),
      executor: createEchoExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      logger,
    });

    await collect(
      node.handle(await signedEnvelope(SECRET_PROMPT, { expiresAtMs: 999 })),
    );

    expect(entries.map((entry) => entry.event)).toEqual(["request.denied"]);
    expect(entries[0]?.meta).toMatchObject({
      errorCode: "EXPIRED",
      message: "envelope expired",
    });
  });

  it("emits peer.forward when work is routed to a peer", async () => {
    const { logger, entries } = createMemoryLogger();
    const connection: PeerConnection = {
      async *execute(envelope): AsyncIterable<ExecutionEvent> {
        yield { requestId: envelope.requestId, sequence: 0, type: "accepted" };
        yield { requestId: envelope.requestId, sequence: 1, type: "completed" };
      },
      close: async () => {},
    };
    const node = createInProcessNode({
      identity: await nodeIdentity(),
      executor: createEchoExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: "http://127.0.0.1:9999", trustProfile: "owned" }],
      dial: async () => connection,
      logger,
    });

    await collect(node.handle(await signedEnvelope(SECRET_PROMPT)));

    expect(entries.map((entry) => entry.event)).toContain("peer.forward");
    expect(
      entries.find((entry) => entry.event === "peer.forward")?.meta,
    ).toMatchObject({ peer: "http://127.0.0.1:9999", trustProfile: "owned" });
  });

  it("emits peer.unavailable when every peer fails to dial", async () => {
    const { logger, entries } = createMemoryLogger();
    const node = createInProcessNode({
      identity: await nodeIdentity(),
      executor: createEchoExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: "http://127.0.0.1:9999", trustProfile: "owned" }],
      dial: async () => {
        throw new Error("connection refused");
      },
      logger,
    });

    await collect(node.handle(await signedEnvelope(SECRET_PROMPT)));

    expect(entries.filter((entry) => entry.event === "peer.unavailable")).not.toHaveLength(
      0,
    );
  });

  it("emits checkpoint.rehydrated when a signed checkpoint is accepted", async () => {
    const identity = await nodeIdentity();
    const source = createInProcessNode({
      identity,
      executor: createEchoExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });
    await collect(source.handle(await signedEnvelope(SECRET_PROMPT)));
    const checkpoint = source.exportCheckpoint(asSessionId("session_1"));
    expect(checkpoint).not.toBeNull();

    const { logger, entries } = createMemoryLogger();
    const target = createInProcessNode({
      identity,
      executor: createEchoExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      logger,
    });

    await expect(target.rehydrateCheckpoint(checkpoint!)).resolves.toMatchObject({
      ok: true,
    });

    expect(entries.map((entry) => entry.event)).toEqual(["checkpoint.rehydrated"]);
    expect(entries[0]?.meta).toMatchObject({ sessionId: "session_1", version: 1 });
    expect(JSON.stringify(entries)).not.toContain("hunter2");
  });

  it("stays silent when no logger is supplied", async () => {
    const node = createInProcessNode({
      identity: await nodeIdentity(),
      executor: createEchoExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await expect(
      collect(node.handle(await signedEnvelope(SECRET_PROMPT))),
    ).resolves.not.toHaveLength(0);
  });
});
