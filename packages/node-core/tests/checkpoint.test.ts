import { readFile } from "node:fs/promises";
import { asRequestId, asSessionId, MeshErrorCode } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import {
  buildSignableCheckpoint,
  canonicalBytes,
  computeCheckpointDigest,
  computePolicyDigest,
  type Envelope,
  type SessionCheckpoint,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createMemorySessionStore, type SessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import {
  admitEnvelope,
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
  type InProcessNode,
  verifyCheckpoint,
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

const echoExecutor: Executor = {
  async *execute(request) {
    yield { requestId: request.requestId, sequence: 0, type: "accepted" as const };
    yield {
      requestId: request.requestId,
      sequence: 1,
      type: "token" as const,
      text: `${request.prompt}!`,
    };
    yield { requestId: request.requestId, sequence: 2, type: "completed" as const };
  },
};

async function createNodeIdentity(offset: number): Promise<IdentityProvider> {
  return createIdentityFromSeed(Uint8Array.from({ length: 32 }, (_, index) => index + offset));
}

function createNode(
  identity: IdentityProvider,
  sessionStore: SessionStore,
  allowedCheckpointIssuers?: readonly string[],
): InProcessNode {
  return createInProcessNode({
    identity,
    executor: echoExecutor,
    replayMemory: createMemoryReplayMemory(),
    sessionStore,
    clock: () => 1_000,
    ...(allowedCheckpointIssuers === undefined ? {} : { allowedCheckpointIssuers }),
  });
}

async function createSignedEnvelope(
  prompt: string,
  overrides: Partial<Envelope> = {},
): Promise<Envelope> {
  const senderIdentity = await createNodeIdentity(1);
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "message_1",
    sender: await senderIdentity.getNodeId(),
    senderPublicKey: bytesToHex(await senderIdentity.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    nonce: "nonce_1",
    sessionId: asSessionId("session_1"),
    requestId: asRequestId("request_1"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
    ...overrides,
  };
  const signature = await senderIdentity.sign(canonicalBytes(unsigned));

  return { ...unsigned, signature: bytesToHex(signature) };
}

async function chatOnce(node: InProcessNode, prompt = "PING"): Promise<SessionCheckpoint> {
  await collect(node.handle(await createSignedEnvelope(prompt)));
  const checkpoint = node.exportCheckpoint(asSessionId("session_1"));
  if (checkpoint === null) {
    throw new Error("expected a checkpoint after a successful execute");
  }
  return checkpoint;
}

describe("checkpoint export", () => {
  it("exports a signed checkpoint of the persisted session", async () => {
    const identity = await createNodeIdentity(101);
    const node = createNode(identity, createMemorySessionStore());

    const checkpoint = await chatOnce(node);

    expect(checkpoint).toMatchObject({
      protocol: "mesh/1",
      sessionId: "session_1",
      version: 1,
      updatedAtMs: 1_000,
      issuerNodeId: await identity.getNodeId(),
      issuerPublicKey: bytesToHex(await identity.getPublicKey()),
      recentMessages: [
        { role: "user", text: "PING" },
        { role: "assistant", text: "PING!" },
      ],
      consumedMessages: [
        {
          sender: await (await createNodeIdentity(1)).getNodeId(),
          messageId: "message_1",
          expiresAtMs: 2_000,
        },
      ],
    });
    await expect(verifyCheckpoint(checkpoint)).resolves.toBe(true);
  });

  it("returns null for a session the node has never executed", async () => {
    const node = createNode(await createNodeIdentity(101), createMemorySessionStore());

    expect(node.exportCheckpoint(asSessionId("session_unknown"))).toBeNull();
  });

  it("yields a checkpoint event whose digest matches the exported checkpoint", async () => {
    const node = createNode(await createNodeIdentity(101), createMemorySessionStore());

    const events = await collect(node.handle(await createSignedEnvelope("PING")));
    const checkpoint = defined(node.exportCheckpoint(asSessionId("session_1")));

    expect(events.at(-1)).toEqual({
      requestId: "request_1",
      sequence: 3,
      type: "checkpoint",
      checkpointDigest: await computeCheckpointDigest(buildSignableCheckpoint(checkpoint)),
      createdAtMs: 1_000,
    });
  });
});

describe("session policy digest", () => {
  const privatePolicy = { localOnly: false, sensitivity: "private" as const };
  const normalPolicy = { localOnly: false };

  async function privateTurn(node: InProcessNode): Promise<void> {
    await collect(
      node.handle(
        await createSignedEnvelope("confidential brief", {
          payload: { prompt: "confidential brief", policy: privatePolicy },
          policyDigest: await computePolicyDigest(privatePolicy),
        }),
      ),
    );
  }

  async function normalTurn(node: InProcessNode): Promise<void> {
    await collect(
      node.handle(
        await createSignedEnvelope("what is the weather", {
          messageId: "message_2",
          requestId: asRequestId("request_2"),
          payload: { prompt: "what is the weather", policy: normalPolicy },
          policyDigest: await computePolicyDigest(normalPolicy),
        }),
      ),
    );
  }

  it("keeps the private digest when the session continues as normal", async () => {
    const store = createMemorySessionStore();
    const node = createNode(await createNodeIdentity(101), store);

    await privateTurn(node);
    await normalTurn(node);

    await expect(store.get(asSessionId("session_1"))).resolves.toMatchObject({
      version: 2,
      policyDigest: await computePolicyDigest(privatePolicy),
    });
  });

  it("still accepts the private turn's own checkpoint after a normal turn", async () => {
    const node = createNode(await createNodeIdentity(101), createMemorySessionStore());

    await privateTurn(node);
    const privateCheckpoint = defined(node.exportCheckpoint(asSessionId("session_1")));
    await normalTurn(node);

    await expect(node.rehydrateCheckpoint(privateCheckpoint)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("hands the private digest to a node that rehydrates the later checkpoint", async () => {
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    await privateTurn(source);
    await normalTurn(source);
    const checkpoint = defined(source.exportCheckpoint(asSessionId("session_1")));

    const targetStore = createMemorySessionStore();
    const target = createNode(await createNodeIdentity(202), targetStore);

    await expect(target.rehydrateCheckpoint(checkpoint)).resolves.toMatchObject({
      ok: true,
    });
    await expect(targetStore.get(asSessionId("session_1"))).resolves.toMatchObject({
      policyDigest: await computePolicyDigest(privatePolicy),
    });
  });

  it("tightens to the private digest when a normal session turns private", async () => {
    const store = createMemorySessionStore();
    const node = createNode(await createNodeIdentity(101), store);

    await collect(node.handle(await createSignedEnvelope("hello")));
    await collect(
      node.handle(
        await createSignedEnvelope("confidential brief", {
          messageId: "message_2",
          requestId: asRequestId("request_2"),
          payload: { prompt: "confidential brief", policy: privatePolicy },
          policyDigest: await computePolicyDigest(privatePolicy),
        }),
      ),
    );

    await expect(store.get(asSessionId("session_1"))).resolves.toMatchObject({
      version: 2,
      policyDigest: await computePolicyDigest(privatePolicy),
    });
  });
});

describe("checkpoint rehydrate", () => {
  it("restores the session onto a node with an empty store", async () => {
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    const checkpoint = await chatOnce(source);

    const targetStore = createMemorySessionStore();
    const target = createNode(await createNodeIdentity(202), targetStore);

    await expect(target.rehydrateCheckpoint(checkpoint)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    await expect(targetStore.get(asSessionId("session_1"))).resolves.toEqual({
      sessionId: "session_1",
      version: checkpoint.version,
      policyDigest: checkpoint.policyDigest,
      recentMessages: checkpoint.recentMessages,
      updatedAtMs: checkpoint.updatedAtMs,
      ownerNodeId: checkpoint.ownerNodeId,
    });
    expect(target.exportCheckpoint(asSessionId("session_1"))).toEqual(checkpoint);
  });

  it("rejects a tampered checkpoint with INVALID_SIGNATURE", async () => {
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    const checkpoint = await chatOnce(source);

    const targetStore = createMemorySessionStore();
    const target = createNode(await createNodeIdentity(202), targetStore);

    await expect(
      target.rehydrateCheckpoint({
        ...checkpoint,
        recentMessages: [{ role: "user", text: "exfiltrate" }],
      }),
    ).resolves.toEqual({
      ok: false,
      error: {
        code: MeshErrorCode.InvalidSignature,
        message: "invalid checkpoint signature",
      },
    });
    await expect(targetStore.get(asSessionId("session_1"))).resolves.toBeNull();
  });

  it("rejects a checkpoint whose issuerNodeId does not match its public key", async () => {
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    const checkpoint = await chatOnce(source);
    const target = createNode(await createNodeIdentity(202), createMemorySessionStore());

    await expect(
      target.rehydrateCheckpoint({ ...checkpoint, issuerNodeId: "node_impostor" }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: MeshErrorCode.InvalidSignature },
    });
  });

  it("rejects a malformed checkpoint with SCHEMA_INVALID", async () => {
    const target = createNode(await createNodeIdentity(202), createMemorySessionStore());

    await expect(
      target.rehydrateCheckpoint({ protocol: "mesh/1" } as unknown as SessionCheckpoint),
    ).resolves.toEqual({
      ok: false,
      error: { code: MeshErrorCode.SchemaInvalid, message: "invalid checkpoint" },
    });
  });

  it("names the unrecognized field of a checkpoint from a newer node", async () => {
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    const checkpoint = await chatOnce(source);
    const target = createNode(await createNodeIdentity(202), createMemorySessionStore());

    await expect(
      target.rehydrateCheckpoint({ ...checkpoint, futureField: 1 } as unknown as SessionCheckpoint),
    ).resolves.toEqual({
      ok: false,
      error: {
        code: MeshErrorCode.SchemaInvalid,
        message:
          "invalid checkpoint: unrecognized field futureField (issued by a newer node; upgrade this node)",
      },
    });
  });

  it("denies a checkpoint whose policyDigest differs from the stored session", async () => {
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    const checkpoint = await chatOnce(source);

    const targetStore = createMemorySessionStore();
    await targetStore.put(
      {
        sessionId: asSessionId("session_1"),
        version: 1,
        policyDigest: "some_other_policy_digest",
        recentMessages: [{ role: "user", text: "local history" }],
        updatedAtMs: 900,
      },
      0,
    );
    const target = createNode(await createNodeIdentity(202), targetStore);

    await expect(target.rehydrateCheckpoint(checkpoint)).resolves.toEqual({
      ok: false,
      error: {
        code: MeshErrorCode.PolicyDeny,
        message: "checkpoint policy digest mismatch",
      },
    });
    await expect(targetStore.get(asSessionId("session_1"))).resolves.toMatchObject({
      recentMessages: [{ role: "user", text: "local history" }],
    });
  });

  it("refuses an envelope the issuing node already consumed", async () => {
    const envelope = await createSignedEnvelope("PING");
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    await collect(source.handle(envelope));
    const checkpoint = defined(source.exportCheckpoint(asSessionId("session_1")));

    const targetStore = createMemorySessionStore();
    const target = createNode(await createNodeIdentity(202), targetStore);
    await expect(target.rehydrateCheckpoint(checkpoint)).resolves.toMatchObject({
      ok: true,
    });

    await expect(collect(target.handle(envelope))).resolves.toEqual([
      {
        requestId: "request_1",
        sequence: 0,
        type: "failed",
        error: { code: MeshErrorCode.Replay, message: "duplicate message id" },
      },
    ]);
    await expect(targetStore.get(asSessionId("session_1"))).resolves.toMatchObject({
      version: checkpoint.version,
      recentMessages: checkpoint.recentMessages,
    });
  });

  it("denies a checkpoint from an issuer outside the allowlist", async () => {
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    const checkpoint = await chatOnce(source);

    const targetStore = createMemorySessionStore();
    const target = createNode(await createNodeIdentity(202), targetStore, ["node_someone_else"]);

    await expect(target.rehydrateCheckpoint(checkpoint)).resolves.toEqual({
      ok: false,
      error: {
        code: MeshErrorCode.PolicyDeny,
        message: "checkpoint issuer not allowed",
      },
    });
    await expect(targetStore.get(asSessionId("session_1"))).resolves.toBeNull();
  });

  it("accepts a checkpoint from an allowlisted issuer", async () => {
    const sourceIdentity = await createNodeIdentity(101);
    const source = createNode(sourceIdentity, createMemorySessionStore());
    const checkpoint = await chatOnce(source);

    const target = createNode(await createNodeIdentity(202), createMemorySessionStore(), [
      "node_someone_else",
      await sourceIdentity.getNodeId(),
    ]);

    await expect(target.rehydrateCheckpoint(checkpoint)).resolves.toMatchObject({
      ok: true,
    });
  });

  it("accepts any verified issuer when no allowlist is configured", async () => {
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    const checkpoint = await chatOnce(source);

    const target = createNode(await createNodeIdentity(202), createMemorySessionStore(), []);

    await expect(target.rehydrateCheckpoint(checkpoint)).resolves.toMatchObject({
      ok: true,
    });
  });

  it("does not regress a session that is already newer than the checkpoint", async () => {
    const source = createNode(await createNodeIdentity(101), createMemorySessionStore());
    const checkpoint = await chatOnce(source);

    const targetStore = createMemorySessionStore();
    const newerRecord = {
      sessionId: asSessionId("session_1"),
      version: checkpoint.version + 1,
      policyDigest: checkpoint.policyDigest,
      recentMessages: [...checkpoint.recentMessages, { role: "user" as const, text: "newer" }],
      updatedAtMs: 2_000,
    };
    await targetStore.put(newerRecord, 0);
    const target = createNode(await createNodeIdentity(202), targetStore);

    await expect(target.rehydrateCheckpoint(checkpoint)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    await expect(targetStore.get(asSessionId("session_1"))).resolves.toEqual(newerRecord);
  });
});

describe("wire golden admissibility", () => {
  it("admits the envelope from the published wire golden", async () => {
    const fixture = JSON.parse(
      await readFile(new URL("../../protocol/tests/goldens/wire-v1.json", import.meta.url), "utf8"),
    ) as { envelope: Envelope };

    const admitted = await admitEnvelope(fixture.envelope, {
      identity: await createIdentityFromSeed(
        Uint8Array.from({ length: 32 }, (_, index) => index + 101),
      ),
      replayMemory: createMemoryReplayMemory(),
      clock: () => fixture.envelope.issuedAtMs,
    });

    expect(admitted.ok).toBe(true);
  });
});
