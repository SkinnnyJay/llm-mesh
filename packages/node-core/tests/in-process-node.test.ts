import { MeshErrorCode, asRequestId, asSessionId, publicError } from "@mesh/domain";
import type { PeerRef } from "../src/index.js";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type SignableEnvelope,
  type ExecutionEvent,
  type PeerConnection,
  type SessionCheckpoint,
  PeerRefusedError,
} from "@mesh/protocol";
import { createIdentityFromSeed, verifyEd25519 } from "@mesh/identity";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it, vi } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  signCheckpoint,
  type Executor,
} from "../src/index.js";

vi.mock("@mesh/protocol", async (importActual) => {
  const actual = await importActual<typeof import("@mesh/protocol")>();
  return { ...actual, computePolicyDigest: vi.fn(actual.computePolicyDigest) };
});

vi.mock("@mesh/identity", async (importActual) => {
  const actual = await importActual<typeof import("@mesh/identity")>();
  return { ...actual, verifyEd25519: vi.fn(actual.verifyEd25519) };
});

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
  overrides: Partial<Envelope> = {},
): Promise<Envelope> {
  const senderIdentity = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 1),
  );
  const sender = await senderIdentity.getNodeId();
  const senderPublicKey = await senderIdentity.getPublicKey();
  const policy = { localOnly: false };
  const envelopeWithoutSignature: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "message_1",
    sender,
    senderPublicKey: bytesToHex(senderPublicKey),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    nonce: "nonce_1",
    sessionId: asSessionId("session_1"),
    requestId: asRequestId("request_1"),
    policyDigest: await computePolicyDigest(policy),
    payload: {
      prompt,
      policy,
    },
    ...overrides,
  };
  const signature = await senderIdentity.sign(
    canonicalBytes(envelopeWithoutSignature),
  );

  return {
    ...envelopeWithoutSignature,
    signature: bytesToHex(signature),
  };
}

describe("createInProcessNode", () => {
  it("rejects expired envelopes before execution", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("hello mesh", {
      expiresAtMs: 999,
    });

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.Expired,
          message: "envelope expired",
        },
      },
    ]);
  });

  it("rejects a tampered envelope with INVALID_SIGNATURE", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("hello mesh");

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await expect(
      collect(
        node.handle({
          ...envelope,
          payload: {
            prompt: "tampered prompt",
            policy: { localOnly: false },
          },
        }),
      ),
    ).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.InvalidSignature,
          message: "invalid envelope signature",
        },
      },
    ]);
  });

  it("rejects duplicate message ids before executing again", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("hello mesh");
    let executions = 0;
    const executor: Executor = {
      execute(request) {
        executions += 1;
        return createWordExecutor().execute(request);
      },
    };

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await collect(node.handle(envelope));
    await expect(collect(node.handle(envelope))).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.Replay,
          message: "duplicate message id",
        },
      },
    ]);
    expect(executions).toBe(1);
  });

  it("stops an executor that exceeds the total response byte budget", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const executor: Executor = {
      async *execute(request) {
        yield { requestId: request.requestId, sequence: 0, type: "accepted" };
        for (let sequence = 1; sequence <= 3; sequence += 1) {
          yield {
            requestId: request.requestId,
            sequence,
            type: "token",
            text: "x".repeat(65_536),
          };
        }
        yield { requestId: request.requestId, sequence: 4, type: "completed" };
      },
    };
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    const events = await collect(node.handle(await createSignedEnvelope("bounded output")));

    expect(events.at(-1)).toEqual({
      requestId: "request_1",
      sequence: 3,
      type: "failed",
      error: {
        code: MeshErrorCode.ResourceExceeded,
        message: "executor response exceeded byte budget",
      },
    });
    expect(node.exportCheckpoint(asSessionId("session_1"))).toBeNull();
  });

  it("rejects replay without calling signature verify on second attempt", async () => {
    // Admission order (CLAUDE.md): the replay check is cheap and must come
    // before the expensive Ed25519 verify, or a replayed envelope still costs
    // a signature check per delivery.
    //
    // The spy has to be on the real `verifyEd25519`, not on a hand-rolled
    // IdentityProvider: a counter nothing increments makes the assertion
    // `0 === 0`, true whatever admission does. The first assertion below is
    // what catches that.
    const identity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const verify = vi.mocked(verifyEd25519);
    verify.mockClear();
    const envelope = await createSignedEnvelope("hello mesh");

    const node = createInProcessNode({
      identity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await collect(node.handle(envelope));
    const verifiesAfterFirst = verify.mock.calls.length;
    expect(verifiesAfterFirst).toBeGreaterThan(0);

    await expect(collect(node.handle(envelope))).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: { code: MeshErrorCode.Replay, message: "duplicate message id" },
      },
    ]);

    expect(verify.mock.calls.length).toBe(verifiesAfterFirst);
  });

  it("resume serves cached events without re-executing", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("hello mesh world");
    let executions = 0;
    const executor: Executor = {
      execute(request) {
        executions += 1;
        return createWordExecutor().execute(request);
      },
    };

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await collect(node.handle(envelope));
    expect(executions).toBe(1);

    const resumed = await collect(node.handle(envelope, { resumeFromSequence: 1 }));
    expect(executions).toBe(1);
    expect(resumed).toEqual([
      { requestId: envelope.requestId, sequence: 2, type: "token", text: " mesh" },
      { requestId: envelope.requestId, sequence: 3, type: "token", text: " world" },
      { requestId: envelope.requestId, sequence: 4, type: "completed" },
    ]);
  });

  it("evicts the oldest cached request once maxCachedRequests is exceeded", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelopes = await Promise.all(
      [1, 2, 3].map((turn) =>
        createSignedEnvelope("hello mesh world", {
          messageId: `message_${turn}`,
          requestId: asRequestId(`request_${turn}`),
        }),
      ),
    );

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      maxCachedRequests: 2,
    });

    for (const envelope of envelopes) {
      await collect(node.handle(envelope));
    }

    // The newest two requests still resume from cache.
    await expect(
      collect(node.handle(envelopes[2]!, { resumeFromSequence: 3 })),
    ).resolves.toEqual([
      { requestId: "request_3", sequence: 4, type: "completed" },
    ]);

    // The oldest was evicted, so its events are gone and the turn is refused
    // as a replay rather than executed a second time.
    await expect(
      collect(node.handle(envelopes[0]!, { resumeFromSequence: 3 })),
    ).resolves.toEqual([
      {
        requestId: "request_1",
        sequence: 0,
        type: "failed",
        error: { code: MeshErrorCode.Replay, message: "duplicate message id" },
      },
    ]);
  });

  it("replay rejection does not invoke computePolicyDigest", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("hello mesh");

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await collect(node.handle(envelope));

    const digestSpy = vi.mocked(computePolicyDigest);
    digestSpy.mockClear();

    await expect(collect(node.handle(envelope))).resolves.toMatchObject([
      { type: "failed", error: { code: MeshErrorCode.Replay } },
    ]);

    expect(digestSpy).not.toHaveBeenCalled();
  });

  it("resumeFromSequence on a fresh node with no cache is rejected as replay", async () => {
    const sharedReplayMemory = createMemoryReplayMemory();
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("hello mesh");
    let executions = 0;
    const executor: Executor = {
      execute(request) {
        executions += 1;
        return createWordExecutor().execute(request);
      },
    };

    const nodeA = createInProcessNode({
      identity: nodeIdentity,
      executor,
      replayMemory: sharedReplayMemory,
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });
    await collect(nodeA.handle(envelope));
    expect(executions).toBe(1);

    const nodeB = createInProcessNode({
      identity: nodeIdentity,
      executor,
      replayMemory: sharedReplayMemory,
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await expect(
      collect(nodeB.handle(envelope, { resumeFromSequence: 0 })),
    ).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: { code: MeshErrorCode.Replay, message: "duplicate message id" },
      },
    ]);
    expect(executions).toBe(1);
  });

  it("streams accepted, tokens, and completion and persists the session", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("hello mesh world");
    const sessionStore = createMemorySessionStore();

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore,
      clock: () => 1_000,
    });

    await expect(collect(node.handle(envelope))).resolves.toMatchObject([
      { requestId: envelope.requestId, sequence: 0, type: "accepted" },
      { requestId: envelope.requestId, sequence: 1, type: "token", text: "hello" },
      { requestId: envelope.requestId, sequence: 2, type: "token", text: " mesh" },
      { requestId: envelope.requestId, sequence: 3, type: "token", text: " world" },
      { requestId: envelope.requestId, sequence: 4, type: "completed" },
      { requestId: envelope.requestId, sequence: 5, type: "checkpoint" },
    ]);

    await expect(sessionStore.get(asSessionId("session_1"))).resolves.toEqual({
      sessionId: asSessionId("session_1"),
      version: 1,
      policyDigest: envelope.policyDigest,
      recentMessages: [
        { role: "user", text: "hello mesh world" },
        { role: "assistant", text: "hello mesh world" },
      ],
      updatedAtMs: 1_000,
    });
  });
});

describe("createInProcessNode with static peers", () => {
  it("forwards to the first peer instead of running the local executor", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    const remoteEvents: ExecutionEvent[] = [
      { requestId: envelope.requestId, sequence: 0, type: "accepted" },
      { requestId: envelope.requestId, sequence: 1, type: "token", text: "PONG!" },
      { requestId: envelope.requestId, sequence: 2, type: "completed" },
    ];
    let localExecutions = 0;
    const localExecutor: Executor = {
      execute(request) {
        localExecutions += 1;
        return createWordExecutor().execute(request);
      },
    };
    const dialedUrls: string[] = [];
    let closes = 0;
    const sessionStore = createMemorySessionStore();

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: localExecutor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore,
      clock: () => 1_000,
      peers: [{ baseUrl: "http://127.0.0.1:8788" }],
      dial: async (baseUrl): Promise<PeerConnection> => {
        dialedUrls.push(baseUrl);
        return {
          async *execute() {
            yield* remoteEvents;
          },
          async close() {
            closes += 1;
          },
        };
      },
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual(remoteEvents);
    expect(localExecutions).toBe(0);
    expect(dialedUrls).toEqual(["http://127.0.0.1:8788"]);
    expect(closes).toBe(1);
    await expect(sessionStore.get(asSessionId("session_1"))).resolves.toBeNull();
  });

  it("passes the envelope and handle options through to the peer", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    let seenEnvelope: Envelope | undefined;
    let seenResumeFromSequence: number | undefined;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: "http://127.0.0.1:8788" }],
      dial: async (): Promise<PeerConnection> => ({
        async *execute(forwarded, options) {
          seenEnvelope = forwarded;
          seenResumeFromSequence = options?.resumeFromSequence;
          yield {
            requestId: forwarded.requestId,
            sequence: 2,
            type: "completed" as const,
          };
        },
        async close() {},
      }),
    });

    await collect(node.handle(envelope, { resumeFromSequence: 1 }));

    expect(seenEnvelope).toEqual(envelope);
    expect(seenResumeFromSequence).toBe(1);
  });

  it("still remembers the message id so duplicates are rejected as replay", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    let dials = 0;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: "http://127.0.0.1:8788" }],
      dial: async (): Promise<PeerConnection> => {
        dials += 1;
        return {
          async *execute(forwarded) {
            yield {
              requestId: forwarded.requestId,
              sequence: 0,
              type: "completed" as const,
            };
          },
          async close() {},
        };
      },
    });

    await collect(node.handle(envelope));
    await expect(collect(node.handle(envelope))).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: { code: MeshErrorCode.Replay, message: "duplicate message id" },
      },
    ]);
    expect(dials).toBe(1);
  });

  it("fails with EXECUTOR_UNAVAILABLE when dialing the peer rejects", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    let localExecutions = 0;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: {
        execute(request) {
          localExecutions += 1;
          return createWordExecutor().execute(request);
        },
      },
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: "http://127.0.0.1:8788" }],
      dial: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:8788");
      },
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.ExecutorUnavailable,
          message: "peer unavailable",
        },
      },
    ]);
    expect(localExecutions).toBe(0);
  });

  it("skips a peer that refuses before streaming and forwards to the next", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    const served: ExecutionEvent[] = [
      { requestId: envelope.requestId, sequence: 0, type: "accepted" as const },
      { requestId: envelope.requestId, sequence: 1, type: "completed" as const },
    ];
    const dialedUrls: string[] = [];

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://127.0.0.1:8788" },
        { baseUrl: "http://127.0.0.1:8789" },
      ],
      dial: async (baseUrl): Promise<PeerConnection> => {
        dialedUrls.push(baseUrl);
        if (baseUrl === "http://127.0.0.1:8788") {
          return {
            async *execute() {
              throw new PeerRefusedError(
                publicError(MeshErrorCode.SchemaInvalid, "invalid envelope"),
              );
            },
            async close() {},
          };
        }
        return {
          async *execute() {
            yield* served;
          },
          async close() {},
        };
      },
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual(served);
    expect(dialedUrls).toEqual([
      "http://127.0.0.1:8788",
      "http://127.0.0.1:8789",
    ]);
  });

  it("does not fail over when a peer refuses after events were already yielded", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    const dialedUrls: string[] = [];

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://127.0.0.1:8788" },
        { baseUrl: "http://127.0.0.1:8789" },
      ],
      dial: async (baseUrl): Promise<PeerConnection> => {
        dialedUrls.push(baseUrl);
        return {
          async *execute() {
            yield {
              requestId: envelope.requestId,
              sequence: 0,
              type: "accepted" as const,
            };
            throw new PeerRefusedError(
              publicError(MeshErrorCode.PolicyDeny, "denied mid-stream"),
            );
          },
          async close() {},
        };
      },
    });

    // Acknowledged output must never be duplicated on another peer, so a
    // refusal that arrives after the first event retires the request. The
    // failure continues the stream's numbering rather than restarting at 0 —
    // a client resumes from the highest sequence it saw, so a terminal event
    // numbered below the events before it is one it would filter away.
    await expect(collect(node.handle(envelope))).resolves.toEqual([
      { requestId: envelope.requestId, sequence: 0, type: "accepted" },
      {
        requestId: envelope.requestId,
        sequence: 1,
        type: "failed",
        error: {
          code: MeshErrorCode.ExecutorUnavailable,
          message: "peer unavailable",
        },
      },
    ]);
    expect(dialedUrls).toEqual(["http://127.0.0.1:8788"]);
  });

  it("fails with EXECUTOR_UNAVAILABLE when the peer stream breaks mid-flight", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    let closes = 0;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: "http://127.0.0.1:8788" }],
      dial: async (): Promise<PeerConnection> => ({
        async *execute(forwarded) {
          yield { requestId: forwarded.requestId, sequence: 0, type: "accepted" as const };
          throw new Error("stream aborted");
        },
        async close() {
          closes += 1;
        },
      }),
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual([
      { requestId: envelope.requestId, sequence: 0, type: "accepted" },
      // Continues after the accepted event above rather than restarting at 0.
      {
        requestId: envelope.requestId,
        sequence: 1,
        type: "failed",
        error: {
          code: MeshErrorCode.ExecutorUnavailable,
          message: "peer unavailable",
        },
      },
    ]);
    expect(closes).toBe(1);
  });

  it("rejects construction when peers are configured without a dial function", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );

    expect(() =>
      createInProcessNode({
        identity: nodeIdentity,
        executor: createWordExecutor(),
        replayMemory: createMemoryReplayMemory(),
        sessionStore: createMemorySessionStore(),
        peers: [{ baseUrl: "http://127.0.0.1:8788" }],
      }),
    ).toThrow(/dial/);
  });

  // Guards in-process-node's `if (!policy.localOnly)` gate. Admission only
  // accepts localOnly work from the local node, so the node shares the
  // sender's identity here.
  it("runs local-only work locally even when peers are configured", async () => {
    const selfIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    );
    const policy = { localOnly: true };
    const envelope = await createSignedEnvelope("hello mesh", {
      payload: { prompt: "hello mesh", policy },
      policyDigest: await computePolicyDigest(policy),
    });
    let localExecutions = 0;
    let dials = 0;

    const node = createInProcessNode({
      identity: selfIdentity,
      executor: {
        execute(request) {
          localExecutions += 1;
          return createWordExecutor().execute(request);
        },
      },
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: "http://127.0.0.1:8788" }],
      dial: async (): Promise<PeerConnection> => {
        dials += 1;
        throw new Error("must not dial for local-only work");
      },
    });

    const events = await collect(node.handle(envelope));

    expect(events.map((event) => event.type)).toContain("completed");
    expect(localExecutions).toBe(1);
    expect(dials).toBe(0);
  });

  it("denies private work when every peer is public, without dialing or executing", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const policy = { localOnly: false, sensitivity: "private" as const };
    const envelope = await createSignedEnvelope("secret", {
      payload: { prompt: "secret", policy },
      policyDigest: await computePolicyDigest(policy),
    });
    let localExecutions = 0;
    let dials = 0;
    const sessionStore = createMemorySessionStore();

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: {
        execute(request) {
          localExecutions += 1;
          return createWordExecutor().execute(request);
        },
      },
      replayMemory: createMemoryReplayMemory(),
      sessionStore,
      clock: () => 1_000,
      peers: [{ baseUrl: "http://public.example:8790", trustProfile: "public" }],
      dial: async (): Promise<PeerConnection> => {
        dials += 1;
        throw new Error("must not dial a public peer for private work");
      },
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.PolicyDeny,
          message: "no owned peer for private work",
        },
      },
    ]);
    expect(dials).toBe(0);
    expect(localExecutions).toBe(0);
    await expect(sessionStore.get(asSessionId("session_1"))).resolves.toBeNull();
  });

  // The two POLICY_DENY paths — filtered-to-nothing, and every eligible peer
  // exhausted — must stay the same refusal. This one reaches the second path
  // via a failing probe rather than a failing dial, which nothing covered.
  it("denies with POLICY_DENY when the only owned peer fails its probe", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const policy = { localOnly: false, sensitivity: "private" as const };
    const envelope = await createSignedEnvelope("secret", {
      payload: { prompt: "secret", policy },
      policyDigest: await computePolicyDigest(policy),
    });
    let dials = 0;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://127.0.0.1:8788", trustProfile: "owned" },
        { baseUrl: "http://public.example:8790", trustProfile: "public" },
      ],
      probe: async () => false,
      dial: async (): Promise<PeerConnection> => {
        dials += 1;
        throw new Error("must not dial when the probe refused");
      },
    });

    const events = await collect(node.handle(envelope));

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: {
        code: MeshErrorCode.PolicyDeny,
        message: "no owned peer for private work",
      },
    });
    expect(dials).toBe(0);
  });

  it("denies with POLICY_DENY when owned peers fail but public peers remain", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const policy = { localOnly: false, sensitivity: "private" as const };
    const envelope = await createSignedEnvelope("secret", {
      payload: { prompt: "secret", policy },
      policyDigest: await computePolicyDigest(policy),
    });
    let localExecutions = 0;
    let dialAttempts = 0;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: {
        execute(request) {
          localExecutions += 1;
          return createWordExecutor().execute(request);
        },
      },
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://dead-owned.example:8789", trustProfile: "owned" },
        { baseUrl: "http://public.example:8790", trustProfile: "public" },
      ],
      dial: async () => {
        dialAttempts += 1;
        throw new Error("connect ECONNREFUSED");
      },
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.PolicyDeny,
          message: "no owned peer for private work",
        },
      },
    ]);
    expect(dialAttempts).toBe(1);
    expect(localExecutions).toBe(0);
  });

  it("forwards private work to an owned peer", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const policy = { localOnly: false, sensitivity: "private" as const };
    const envelope = await createSignedEnvelope("secret", {
      payload: { prompt: "secret", policy },
      policyDigest: await computePolicyDigest(policy),
    });
    const dialedUrls: string[] = [];

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://public.example:8790", trustProfile: "public" },
        { baseUrl: "http://127.0.0.1:8789", trustProfile: "owned" },
      ],
      dial: async (baseUrl): Promise<PeerConnection> => {
        dialedUrls.push(baseUrl);
        return {
          async *execute(forwarded) {
            yield {
              requestId: forwarded.requestId,
              sequence: 0,
              type: "completed" as const,
            };
          },
          async close() {},
        };
      },
    });

    await collect(node.handle(envelope));

    expect(dialedUrls).toEqual(["http://127.0.0.1:8789"]);
  });

  it("runs locally when the peer list is empty", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [],
    });

    await expect(collect(node.handle(envelope))).resolves.toMatchObject([
      { requestId: envelope.requestId, sequence: 0, type: "accepted" },
      { requestId: envelope.requestId, sequence: 1, type: "token", text: "PING" },
      { requestId: envelope.requestId, sequence: 2, type: "completed" },
      { requestId: envelope.requestId, sequence: 3, type: "checkpoint" },
    ]);
  });

  it("skips the first peer on dial failure and succeeds via the second", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    const remoteEvents: ExecutionEvent[] = [
      { requestId: envelope.requestId, sequence: 0, type: "accepted" },
      { requestId: envelope.requestId, sequence: 1, type: "token", text: "PONG!" },
      { requestId: envelope.requestId, sequence: 2, type: "completed" },
    ];
    const dialedUrls: string[] = [];

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://dead.example:8788" },
        { baseUrl: "http://127.0.0.1:8789" },
      ],
      dial: async (baseUrl): Promise<PeerConnection> => {
        dialedUrls.push(baseUrl);
        if (baseUrl.includes("dead")) {
          throw new Error("connect ECONNREFUSED");
        }
        return {
          async *execute() {
            yield* remoteEvents;
          },
          async close() {},
        };
      },
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual(remoteEvents);
    expect(dialedUrls).toEqual(["http://dead.example:8788", "http://127.0.0.1:8789"]);
  });

  it("yields EXECUTOR_UNAVAILABLE once when every peer fails to dial", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    let localExecutions = 0;
    let dialAttempts = 0;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: {
        execute(request) {
          localExecutions += 1;
          return createWordExecutor().execute(request);
        },
      },
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://dead-a.example:8788" },
        { baseUrl: "http://dead-b.example:8789" },
      ],
      dial: async () => {
        dialAttempts += 1;
        throw new Error("connect ECONNREFUSED");
      },
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.ExecutorUnavailable,
          message: "peer unavailable",
        },
      },
    ]);
    expect(dialAttempts).toBe(2);
    expect(localExecutions).toBe(0);
  });

  it("probe returning false skips a peer without dialing it", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("PING");
    const remoteEvents: ExecutionEvent[] = [
      { requestId: envelope.requestId, sequence: 0, type: "completed" },
    ];
    const dialedUrls: string[] = [];

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://unresponsive.example:8788" },
        { baseUrl: "http://127.0.0.1:8789" },
      ],
      dial: async (baseUrl): Promise<PeerConnection> => {
        dialedUrls.push(baseUrl);
        return {
          async *execute() {
            yield* remoteEvents;
          },
          async close() {},
        };
      },
      probe: async (baseUrl) => !baseUrl.includes("unresponsive"),
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual(remoteEvents);
    expect(dialedUrls).toEqual(["http://127.0.0.1:8789"]);
  });

  it("second request for the same session prefers the previously successful peer even when listed later", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 101),
    );
    const peersList: PeerRef[] = [
      { baseUrl: "http://peer-a.example:8001" },
      { baseUrl: "http://peer-b.example:8002" },
    ];
    const envelope1 = await createSignedEnvelope("turn 1");
    const envelope2 = await createSignedEnvelope("turn 2", {
      messageId: "message_2",
      requestId: asRequestId("request_2"),
    });
    const dialOrder: string[] = [];

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: peersList,
      dial: async (url): Promise<PeerConnection> => {
        dialOrder.push(url);
        return {
          async *execute(fwd) {
            yield { requestId: fwd.requestId, sequence: 0, type: "completed" as const };
          },
          async close() {},
        };
      },
    });

    // First call: peer-a listed first → dialed first → becomes sticky
    await collect(node.handle(envelope1));
    expect(dialOrder).toEqual(["http://peer-a.example:8001"]);

    // Reverse so peer-b is now first in list
    peersList.reverse();
    dialOrder.length = 0;

    // Second call, same session: sticky promotes peer-a ahead of peer-b
    await collect(node.handle(envelope2));
    expect(dialOrder[0]).toBe("http://peer-a.example:8001");
  });

  it("falls through to a live peer when the sticky peer is dead, then updates sticky to the new peer", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 101),
    );
    const envelope1 = await createSignedEnvelope("turn 1");
    const envelope2 = await createSignedEnvelope("turn 2", {
      messageId: "message_2",
      requestId: asRequestId("request_2"),
    });
    const envelope3 = await createSignedEnvelope("turn 3", {
      messageId: "message_3",
      requestId: asRequestId("request_3"),
    });
    const dialOrder: string[] = [];
    let peerAAlive = true;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://peer-a.example:8001" },
        { baseUrl: "http://peer-b.example:8002" },
      ],
      dial: async (url): Promise<PeerConnection> => {
        dialOrder.push(url);
        return {
          async *execute(fwd) {
            yield { requestId: fwd.requestId, sequence: 0, type: "completed" as const };
          },
          async close() {},
        };
      },
      probe: async (url) => (url.includes("peer-a") ? peerAAlive : true),
    });

    // Turn 1: peer-a is alive and first → sticky = peer-a
    await collect(node.handle(envelope1));
    expect(dialOrder).toEqual(["http://peer-a.example:8001"]);

    // Peer-a goes down
    peerAAlive = false;
    dialOrder.length = 0;

    // Turn 2: probe skips peer-a, dials peer-b → sticky = peer-b
    await collect(node.handle(envelope2));
    expect(dialOrder).toEqual(["http://peer-b.example:8002"]);

    // Peer-a comes back but peer-b is now sticky
    peerAAlive = true;
    dialOrder.length = 0;

    // Turn 3: sticky = peer-b → peer-b dialed first despite peer-a being listed first
    await collect(node.handle(envelope3));
    expect(dialOrder[0]).toBe("http://peer-b.example:8002");
  });

  it("sticky public peer is bypassed when policy restricts to owned peers only", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i + 101),
    );
    const publicPolicy = { localOnly: false };
    const privatePolicy = { localOnly: false, sensitivity: "private" as const };
    const envelope1 = await createSignedEnvelope("public turn", {
      payload: { prompt: "public turn", policy: publicPolicy },
      policyDigest: await computePolicyDigest(publicPolicy),
    });
    const envelope2 = await createSignedEnvelope("private turn", {
      messageId: "message_2",
      requestId: asRequestId("request_2"),
      payload: { prompt: "private turn", policy: privatePolicy },
      policyDigest: await computePolicyDigest(privatePolicy),
    });
    const dialedUrls: string[] = [];

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://public.example:8790", trustProfile: "public" },
        { baseUrl: "http://owned.example:8791", trustProfile: "owned" },
      ],
      dial: async (url): Promise<PeerConnection> => {
        dialedUrls.push(url);
        return {
          async *execute(fwd) {
            yield { requestId: fwd.requestId, sequence: 0, type: "completed" as const };
          },
          async close() {},
        };
      },
    });

    // Turn 1: public policy → public peer eligible → dialed → sticky = public peer
    await collect(node.handle(envelope1));
    expect(dialedUrls).toEqual(["http://public.example:8790"]);

    dialedUrls.length = 0;

    // Turn 2: private policy → only owned peer eligible → sticky public peer is not in eligible
    // → owned peer is dialed, not the sticky public peer
    await collect(node.handle(envelope2));
    expect(dialedUrls).toEqual(["http://owned.example:8791"]);
  });

  it("denies secret-like prompt with normal policy when every peer is public, without dialing", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const secretPrompt = "my api key is sk-abcdefghijklmnopqrstuvwxyz here";
    const policy = { localOnly: false };
    const envelope = await createSignedEnvelope(secretPrompt, {
      payload: { prompt: secretPrompt, policy },
      policyDigest: await computePolicyDigest(policy),
    });
    let dials = 0;
    let localExecutions = 0;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: {
        execute(request) {
          localExecutions += 1;
          return createWordExecutor().execute(request);
        },
      },
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: "http://public.example:8790", trustProfile: "public" }],
      dial: async (): Promise<PeerConnection> => {
        dials += 1;
        throw new Error("must not dial for secret prompt");
      },
    });

    await expect(collect(node.handle(envelope))).resolves.toEqual([
      {
        requestId: envelope.requestId,
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.PolicyDeny,
          message: "no owned peer for private work",
        },
      },
    ]);
    expect(dials).toBe(0);
    expect(localExecutions).toBe(0);
  });

  it("forwards secret-like prompt with normal policy to an owned peer", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const secretPrompt = "my api key is sk-abcdefghijklmnopqrstuvwxyz here";
    const policy = { localOnly: false };
    const envelope = await createSignedEnvelope(secretPrompt, {
      payload: { prompt: secretPrompt, policy },
      policyDigest: await computePolicyDigest(policy),
    });
    const dialedUrls: string[] = [];

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [
        { baseUrl: "http://public.example:8790", trustProfile: "public" },
        { baseUrl: "http://127.0.0.1:8789", trustProfile: "owned" },
      ],
      dial: async (baseUrl): Promise<PeerConnection> => {
        dialedUrls.push(baseUrl);
        return {
          async *execute(forwarded) {
            yield { requestId: forwarded.requestId, sequence: 0, type: "completed" as const };
          },
          async close() {},
        };
      },
    });

    await collect(node.handle(envelope));

    expect(dialedUrls).toEqual(["http://127.0.0.1:8789"]);
  });

  it("forwards normal prompt to a public peer (secret-upgrade regression)", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const normalPrompt = "What is the capital of France?";
    const policy = { localOnly: false };
    const envelope = await createSignedEnvelope(normalPrompt, {
      payload: { prompt: normalPrompt, policy },
      policyDigest: await computePolicyDigest(policy),
    });
    const dialedUrls: string[] = [];

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: "http://public.example:8790", trustProfile: "public" }],
      dial: async (baseUrl): Promise<PeerConnection> => {
        dialedUrls.push(baseUrl);
        return {
          async *execute(forwarded) {
            yield { requestId: forwarded.requestId, sequence: 0, type: "completed" as const };
          },
          async close() {},
        };
      },
    });

    await collect(node.handle(envelope));

    expect(dialedUrls).toEqual(["http://public.example:8790"]);
  });
});

describe("gateway checkpoint hand-over", () => {
  const peerA = "http://peer-a.example:8001";
  const peerB = "http://peer-b.example:8002";

  /** The checkpoint peer-a would export after answering the first turn. */
  async function workerCheckpoint(policyDigest: string): Promise<SessionCheckpoint> {
    const workerIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 201),
    );
    return signCheckpoint(workerIdentity, {
      protocol: "mesh/1",
      sessionId: "session_1",
      version: 1,
      policyDigest,
      recentMessages: [
        { role: "user", text: "turn 1" },
        { role: "assistant", text: "turn 1" },
      ],
      consumedMessages: [],
      updatedAtMs: 1_000,
      issuerNodeId: await workerIdentity.getNodeId(),
      issuerPublicKey: bytesToHex(await workerIdentity.getPublicKey()),
    });
  }

  async function createGateway(
    overrides: Partial<Parameters<typeof createInProcessNode>[0]>,
    calls: string[],
  ) {
    return createInProcessNode({
      identity: await createIdentityFromSeed(
        Uint8Array.from({ length: 32 }, (_, index) => index + 101),
      ),
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: peerA }, { baseUrl: peerB }],
      dial: async (url): Promise<PeerConnection> => {
        calls.push(`dial ${url}`);
        return {
          async *execute(forwarded) {
            yield { requestId: forwarded.requestId, sequence: 0, type: "completed" as const };
          },
          async close() {},
        };
      },
      ...overrides,
    });
  }

  it("caches the worker's checkpoint and installs it on the next peer", async () => {
    const envelope1 = await createSignedEnvelope("turn 1");
    const envelope2 = await createSignedEnvelope("turn 2", {
      messageId: "message_2",
      requestId: asRequestId("request_2"),
    });
    const checkpoint = await workerCheckpoint(envelope1.policyDigest);
    const calls: string[] = [];
    let peerAAlive = true;

    const node = await createGateway(
      {
        probe: async (url) => (url === peerA ? peerAAlive : true),
        fetchPeerCheckpoint: async (url) => (url === peerA ? checkpoint : null),
        pushPeerCheckpoint: async (url) => {
          calls.push(`push ${url}`);
          return { ok: true, value: undefined };
        },
      },
      calls,
    );

    await collect(node.handle(envelope1));
    expect(calls).toEqual([`dial ${peerA}`]);
    expect(node.exportCheckpoint(asSessionId("session_1"))).toEqual(checkpoint);

    peerAAlive = false;
    calls.length = 0;

    await collect(node.handle(envelope2));
    // peer-b receives the transcript before it is asked to execute.
    expect(calls).toEqual([`push ${peerB}`, `dial ${peerB}`]);
  });

  it("retires a peer that refuses the checkpoint instead of running it empty", async () => {
    const envelope1 = await createSignedEnvelope("turn 1");
    const envelope2 = await createSignedEnvelope("turn 2", {
      messageId: "message_2",
      requestId: asRequestId("request_2"),
    });
    const checkpoint = await workerCheckpoint(envelope1.policyDigest);
    const calls: string[] = [];
    let peerAAlive = true;

    const node = await createGateway(
      {
        probe: async (url) => (url === peerA ? peerAAlive : true),
        fetchPeerCheckpoint: async () => checkpoint,
        pushPeerCheckpoint: async (url) => {
          calls.push(`push ${url}`);
          return {
            ok: false,
            error: { code: MeshErrorCode.PolicyDeny, message: "issuer not allowed" },
          };
        },
      },
      calls,
    );

    await collect(node.handle(envelope1));
    peerAAlive = false;
    calls.length = 0;

    await expect(collect(node.handle(envelope2))).resolves.toEqual([
      {
        requestId: envelope2.requestId,
        sequence: 0,
        type: "failed",
        error: {
          code: MeshErrorCode.ExecutorUnavailable,
          message: "peer unavailable",
        },
      },
    ]);
    expect(calls).toEqual([`push ${peerB}`]);
  });

  it("hands prior transcript to an owned peer even when policy digests differ", async () => {
    const envelope1 = await createSignedEnvelope("turn 1");
    const privatePolicy = { localOnly: false, sensitivity: "private" as const };
    const envelope2 = await createSignedEnvelope("turn 2", {
      messageId: "message_2",
      requestId: asRequestId("request_2"),
      payload: { prompt: "turn 2", policy: privatePolicy },
      policyDigest: await computePolicyDigest(privatePolicy),
    });
    const checkpoint = await workerCheckpoint(envelope1.policyDigest);
    const calls: string[] = [];
    let peerAAlive = true;

    const node = await createGateway(
      {
        probe: async (url) => (url === peerA ? peerAAlive : true),
        fetchPeerCheckpoint: async () => checkpoint,
        pushPeerCheckpoint: async (url) => {
          calls.push(`push ${url}`);
          return { ok: true, value: undefined };
        },
      },
      calls,
    );

    await collect(node.handle(envelope1));
    peerAAlive = false;
    calls.length = 0;

    await collect(node.handle(envelope2));
    // Owned peers may continue the transcript across a sensitivity change;
    // public peers are filtered separately.
    expect(calls).toEqual([`push ${peerB}`, `dial ${peerB}`]);
  });

  it("does not export a transcript a public peer authored", async () => {
    // exportCheckpoint feeds the client's failover cache, and a client pushes
    // what it holds to any --fallback-url, including an owned node. Serving a
    // public peer's transcript here walks straight around the hand-over rule
    // that refuses to install it on owned hardware directly.
    const envelope = await createSignedEnvelope("hello public worker");
    const checkpoint = await workerCheckpoint(envelope.policyDigest);
    const calls: string[] = [];

    const node = await createGateway(
      {
        peers: [{ baseUrl: peerB, trustProfile: "public" }],
        fetchPeerCheckpoint: async () => checkpoint,
      },
      calls,
    );

    await collect(node.handle(envelope));

    expect(node.exportCheckpoint(asSessionId("session_1"))).toBeNull();
  });

  it("exports a transcript an owned peer authored", async () => {
    // The guard must be about origin, not a blanket refusal to export.
    const envelope = await createSignedEnvelope("hello owned worker");
    const checkpoint = await workerCheckpoint(envelope.policyDigest);
    const calls: string[] = [];

    const node = await createGateway(
      {
        peers: [{ baseUrl: peerA, trustProfile: "owned" }],
        fetchPeerCheckpoint: async () => checkpoint,
      },
      calls,
    );

    await collect(node.handle(envelope));

    expect(node.exportCheckpoint(asSessionId("session_1"))).toEqual(checkpoint);
  });

  it("never hands a private-sensitivity transcript to a public peer on a later normal turn", async () => {
    const privatePolicy = { localOnly: false, sensitivity: "private" as const };
    const envelope1 = await createSignedEnvelope("confidential brief", {
      payload: { prompt: "confidential brief", policy: privatePolicy },
      policyDigest: await computePolicyDigest(privatePolicy),
    });
    const envelope2 = await createSignedEnvelope("hello after private", {
      messageId: "message_2",
      requestId: asRequestId("request_2"),
    });
    const checkpoint = await workerCheckpoint(envelope1.policyDigest);
    const calls: string[] = [];
    let peerAAlive = true;

    const node = await createGateway(
      {
        peers: [
          { baseUrl: peerA, trustProfile: "owned" },
          { baseUrl: peerB, trustProfile: "public" },
        ],
        probe: async (url) => (url === peerA ? peerAAlive : true),
        fetchPeerCheckpoint: async () => checkpoint,
        pushPeerCheckpoint: async (url) => {
          calls.push(`push ${url}`);
          return { ok: true, value: undefined };
        },
      },
      calls,
    );

    await collect(node.handle(envelope1));
    peerAAlive = false;
    calls.length = 0;

    await collect(node.handle(envelope2));
    expect(calls).toEqual([`dial ${peerB}`]);
  });

  // Session-keyed caches that evict independently let a checkpoint outlive its
  // "private, owned peers only" marker. The marker is set on every private
  // turn; the checkpoint only when a peer returns a verifiable one — so they
  // fill at different rates and evict in different orders. With a small bound
  // this is reachable in a handful of turns.
  it("keeps the private marker for as long as it keeps the checkpoint", async () => {
    const MAX_SESSIONS = 2;
    const privatePolicy = { localOnly: false, sensitivity: "private" as const };
    const calls: string[] = [];
    let peerAAlive = true;
    // Only session_1 gets a checkpoint back; the filler sessions do not.
    let servingCheckpointFor: string | null = "session_1";

    const checkpoint = await workerCheckpoint(
      await computePolicyDigest(privatePolicy),
    );

    const node = await createGateway(
      {
        maxCachedSessions: MAX_SESSIONS,
        peers: [
          { baseUrl: peerA, trustProfile: "owned" },
          { baseUrl: peerB, trustProfile: "public" },
        ],
        probe: async (url) => (url === peerA ? peerAAlive : true),
        fetchPeerCheckpoint: async (_url, sessionId) =>
          sessionId === servingCheckpointFor ? checkpoint : null,
        pushPeerCheckpoint: async (url) => {
          calls.push(`push ${url}`);
          return { ok: true, value: undefined };
        },
      },
      calls,
    );

    // Private turn on session_1: sets the marker AND caches a checkpoint.
    await collect(
      node.handle(
        await createSignedEnvelope("confidential brief", {
          payload: { prompt: "confidential brief", policy: privatePolicy },
          policyDigest: await computePolicyDigest(privatePolicy),
        }),
      ),
    );

    // Private turns on other sessions that yield no checkpoint: these grow the
    // marker cache only, evicting session_1 from it while its checkpoint stays.
    servingCheckpointFor = null;
    for (let index = 0; index < MAX_SESSIONS + 1; index += 1) {
      await collect(
        node.handle(
          await createSignedEnvelope("filler", {
            messageId: `message_filler_${index}`,
            requestId: asRequestId(`request_filler_${index}`),
            sessionId: asSessionId(`session_filler_${index}`),
            payload: { prompt: "filler", policy: privatePolicy },
            policyDigest: await computePolicyDigest(privatePolicy),
          }),
        ),
      );
    }

    // A later normal turn on session_1 with the owned peer down. The transcript
    // is not textually secret-like, so only the marker can refuse the public peer.
    peerAAlive = false;
    calls.length = 0;
    await collect(
      node.handle(
        await createSignedEnvelope("hello after private", {
          messageId: "message_2",
          requestId: asRequestId("request_2"),
        }),
      ),
    );

    expect(calls).not.toContain(`push ${peerB}`);
  });

  it("never hands a secret-turn checkpoint to a public peer when digests match", async () => {
    const secretPrompt = "my api key is sk-abcdefghijklmnopqrstuvwxyz here";
    const normalPolicy = { localOnly: false };
    const envelope1 = await createSignedEnvelope(secretPrompt, {
      payload: { prompt: secretPrompt, policy: normalPolicy },
      policyDigest: await computePolicyDigest(normalPolicy),
    });
    const envelope2 = await createSignedEnvelope("hello after secret", {
      messageId: "message_2",
      requestId: asRequestId("request_2"),
    });

    const workerIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 201),
    );
    const checkpoint = await signCheckpoint(workerIdentity, {
      protocol: "mesh/1",
      sessionId: "session_1",
      version: 1,
      policyDigest: envelope1.policyDigest,
      recentMessages: [
        { role: "user", text: secretPrompt },
        { role: "assistant", text: "ok" },
      ],
      consumedMessages: [],
      updatedAtMs: 1_000,
      issuerNodeId: await workerIdentity.getNodeId(),
      issuerPublicKey: bytesToHex(await workerIdentity.getPublicKey()),
    });

    const calls: string[] = [];
    let peerAAlive = true;
    const node = await createGateway(
      {
        peers: [
          { baseUrl: peerA, trustProfile: "owned" },
          { baseUrl: peerB, trustProfile: "public" },
        ],
        probe: async (url) => (url === peerA ? peerAAlive : true),
        fetchPeerCheckpoint: async () => checkpoint,
        pushPeerCheckpoint: async (url) => {
          calls.push(`push ${url}`);
          return { ok: true, value: undefined };
        },
      },
      calls,
    );

    await collect(node.handle(envelope1));
    peerAAlive = false;
    calls.length = 0;

    // Turn two is normal, so the public peer is eligible for the new prompt —
    // but must not receive the secret-bearing transcript.
    await collect(node.handle(envelope2));
    expect(calls).toEqual([`dial ${peerB}`]);
  });
  it("refuses an envelope that carries no signature at all", async () => {
    // Refused at parse, not at the signature check: `signature` is required on
    // EnvelopeSchema, so an unsigned envelope never reaches verification. That
    // is the cheaper rejection and the reason SCHEMA_INVALID is the code.
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const signed = await createSignedEnvelope("hello mesh");
    const { signature: _signature, ...unsigned } = signed;

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createWordExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    const events = await collect(node.handle(unsigned as typeof signed));

    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.SchemaInvalid },
    });
  });

});
