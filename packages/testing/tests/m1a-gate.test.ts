import { ed25519 } from "@noble/curves/ed25519.js";
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import {
  createIdentityFromSeed,
  createWebCryptoIdentity, verifyEd25519 } from "@mesh/identity";
import {
  createInProcessNode,
  createMemoryReplayMemory,
} from "@mesh/node-core";
import {
  buildSignableEnvelope,
  canonicalBytes,
  canonicalJson,
  computePolicyDigest,
  type DataPolicy,
  type Envelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import { MeshTestHarness, createFakeExecutor } from "../src/index.js";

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

async function createSignedEnvelope(
  prompt: string,
  policy: DataPolicy = { localOnly: false },
  overrides: Partial<Envelope> = {},
): Promise<Envelope> {
  const senderIdentity = await createWebCryptoIdentity();
  const sender = await senderIdentity.getNodeId();
  const senderPublicKey = await senderIdentity.getPublicKey();
  const envelopeWithoutSignature: Envelope = {
    protocol: "mesh/1",
    messageId: "message_gate",
    sender,
    senderPublicKey: bytesToHex(senderPublicKey),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    nonce: "nonce_gate",
    sessionId: asSessionId("session_gate"),
    requestId: asRequestId("request_gate"),
    policyDigest: await computePolicyDigest(policy),
    payload: {
      prompt,
      policy,
    },
    signature: "placeholder",
    ...overrides,
  };
  const signature = await senderIdentity.sign(
    canonicalBytes(buildSignableEnvelope(envelopeWithoutSignature)),
  );

  return {
    ...envelopeWithoutSignature,
    signature: bytesToHex(signature),
  };
}

describe("M1a gate", () => {
  it("locks JCS goldens and key-order stability", async () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(
      canonicalJson({
        nested: { z: 2, a: 1 },
        flag: true,
      }),
    ).toBe(
      canonicalJson({
        flag: true,
        nested: { a: 1, z: 2 },
      }),
    );
    await expect(
      computePolicyDigest({
        trustProfileIds: ["owned"],
        localOnly: true,
      }),
    ).resolves.toBe(
      await computePolicyDigest({
        localOnly: true,
        trustProfileIds: ["owned"],
      }),
    );
  });

  it("verifies WebCrypto signatures and maps bad signatures to INVALID_SIGNATURE", async () => {
    const identity = await createWebCryptoIdentity();
    const message = canonicalBytes({ type: "gate", value: 1 });
    const signature = await identity.sign(message);
    const publicKey = await identity.getPublicKey();
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("hello mesh");
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createFakeExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    await expect(verifyEd25519(publicKey, message, signature)).resolves.toBe(true);
    await expect(
      collect(
        node.handle({
          ...envelope,
          payload: {
            prompt: "tampered",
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

  it("preserves WebCrypto and Noble signature parity", async () => {
    const seed = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const identity = await createIdentityFromSeed(seed);
    const message = canonicalBytes({ type: "parity", payload: { a: 1, b: 2 } });
    const webcryptoSignature = await identity.sign(message);
    const publicKey = await identity.getPublicKey();
    const nobleSignature = ed25519.sign(message, seed);

    expect(ed25519.verify(webcryptoSignature, message, publicKey)).toBe(true);
    await expect(verifyEd25519(publicKey, message, nobleSignature)).resolves.toBe(true);
  });

  it("keeps fake executor order and emits CANCELLED on abort", async () => {
    const executor = createFakeExecutor();
    const controller = new AbortController();
    const events = executor.execute({
      requestId: asRequestId("request_cancel"),
      prompt: "alpha beta gamma",
      signal: controller.signal,
    });
    const observed: unknown[] = [];

    for await (const event of events) {
      observed.push(event);
      if (
        typeof event === "object" &&
        event !== null &&
        "type" in event &&
        event.type === "token"
      ) {
        controller.abort();
      }
    }

    expect(observed).toEqual([
      { requestId: asRequestId("request_cancel"), sequence: 0, type: "accepted" },
      {
        requestId: asRequestId("request_cancel"),
        sequence: 1,
        type: "token",
        text: "alpha",
      },
      {
        requestId: asRequestId("request_cancel"),
        sequence: 2,
        type: "failed",
        error: {
          code: MeshErrorCode.Cancelled,
          message: "execution cancelled",
        },
      },
    ]);
  });

  it("round-trips a memory session store record", async () => {
    const store = createMemorySessionStore();
    const record = {
      sessionId: asSessionId("session_round_trip"),
      version: 1,
      policyDigest: "policy_digest",
      recentMessages: [
        { role: "user" as const, text: "hello" },
        { role: "assistant" as const, text: "mesh" },
      ],
      updatedAtMs: 1_000,
    };

    await expect(store.put(record, 0)).resolves.toEqual({ ok: true, value: undefined });
    await expect(store.get(record.sessionId)).resolves.toEqual(record);
  });

  it("streams an in-process chat through the harness happy path", async () => {
    const harness = await MeshTestHarness.create();
    await harness.start();

    await expect(
      collect(harness.client.chat("hello mesh world")),
    ).resolves.toMatchObject([
      { requestId: asRequestId("request_1"), sequence: 0, type: "accepted" },
      { requestId: asRequestId("request_1"), sequence: 1, type: "token", text: "hello" },
      { requestId: asRequestId("request_1"), sequence: 2, type: "token", text: " mesh" },
      { requestId: asRequestId("request_1"), sequence: 3, type: "token", text: " world" },
      { requestId: asRequestId("request_1"), sequence: 4, type: "completed" },
      { requestId: asRequestId("request_1"), sequence: 5, type: "checkpoint" },
    ]);

    await harness.stop();
  });

  it("returns a typed POLICY_DENY path for local-only requests", async () => {
    const nodeIdentity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const envelope = await createSignedEnvelope("secret", { localOnly: true });
    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createFakeExecutor(),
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
          code: MeshErrorCode.PolicyDeny,
          message: "local-only policy denied",
        },
      },
    ]);
  });
});
