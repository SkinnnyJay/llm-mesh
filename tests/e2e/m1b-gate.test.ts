/**
 * M1b layer gate — proves the full stack collaborates correctly:
 *   client → HTTP transport → in-process node → fake executor → SQLite session store
 *
 * G1 (JCS/signatures) is already unit-tested in m1a-gate — skipped here.
 * G2 (import/run) is covered by m1a-gate remaining in the suite.
 */

import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createSqliteSessionStore } from "@mesh/session-sqlite";
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { createInProcessNode, createMemoryReplayMemory } from "@mesh/node-core";
import {
  buildSignableEnvelope,
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type PeerTransport,
} from "@mesh/protocol";
import { createFakeExecutor } from "@mesh/testing";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";

// Fixed seeds for deterministic identities across tests
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);

// Frozen clock so envelopes never expire
const CLOCK = 1_000;
const EXPIRES = CLOCK + 60_000;

function tempDbPath(): string {
  return path.join(os.tmpdir(), `mesh-m1b-${randomBytes(8).toString("hex")}.db`);
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function buildEnvelope(
  prompt: string,
  sessionId = "session_m1b",
  requestId = "req_m1b",
  messageId = "msg_m1b",
): Promise<Envelope> {
  const senderIdentity = await createIdentityFromSeed(CLIENT_SEED);
  const policy = { localOnly: false };
  const base: Envelope = {
    protocol: "mesh/1",
    messageId,
    sender: await senderIdentity.getNodeId(),
    senderPublicKey: hex(await senderIdentity.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: CLOCK,
    expiresAtMs: EXPIRES,
    nonce: `nonce_${messageId}`,
    sessionId: asSessionId(sessionId),
    requestId: asRequestId(requestId),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
    signature: "placeholder",
  };
  const signature = await senderIdentity.sign(
    canonicalBytes(buildSignableEnvelope(base)),
  );
  return { ...base, signature: hex(signature) };
}

// ─── shared transport teardown ──────────────────────────────────────────────

const openTransports: PeerTransport[] = [];

afterEach(async () => {
  while (openTransports.length > 0) {
    await openTransports.pop()!.close();
  }
});

// ─── G5/G8: PING → PONG over HTTP/SSE ──────────────────────────────────────

describe("G5/G8 — PING→PONG streams over HTTP/SSE", () => {
  it("client executes PING! through HTTP transport and receives PONG! events", async () => {
    const nodeIdentity = await createIdentityFromSeed(NODE_SEED);
    const sessionStore = createSqliteSessionStore(tempDbPath());

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createFakeExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore,
      clock: () => CLOCK,
    });

    const transport = createHttpPeerTransport();
    openTransports.push(transport);

    const { baseUrl } = await transport.listen((env, opts) => node.handle(env, opts));
    const connection = await transport.dial(baseUrl);

    const envelope = await buildEnvelope("PING!");
    const events = await collect(connection.execute(envelope));
    await connection.close();
    sessionStore.close();

    expect(events).toMatchObject([
      { requestId: asRequestId("req_m1b"), sequence: 0, type: "accepted" },
      { requestId: asRequestId("req_m1b"), sequence: 1, type: "token", text: "PONG!" },
      { requestId: asRequestId("req_m1b"), sequence: 2, type: "completed" },
      { requestId: asRequestId("req_m1b"), sequence: 3, type: "checkpoint" },
    ]);
  });

  it("/health returns { ok: true, nodeId } matching the node identity", async () => {
    const nodeIdentity = await createIdentityFromSeed(NODE_SEED);
    const expectedNodeId = await nodeIdentity.getNodeId();

    const transport = createHttpPeerTransport({ nodeId: expectedNodeId });
    openTransports.push(transport);

    const { baseUrl } = await transport.listen(async function* () {});
    const health = await fetch(`${baseUrl}/health`);

    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ ok: true, nodeId: expectedNodeId });
  });
});

// ─── G4: SQLite session persisted after successful ping ──────────────────────

describe("G4 — SQLite session persisted after ping", () => {
  it("sessionStore holds user PING! message after successful execution", async () => {
    const nodeIdentity = await createIdentityFromSeed(NODE_SEED);
    const sessionStore = createSqliteSessionStore(tempDbPath());
    const sessionId = asSessionId("session_g4");

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createFakeExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore,
      clock: () => CLOCK,
    });

    const transport = createHttpPeerTransport();
    openTransports.push(transport);

    const { baseUrl } = await transport.listen((env, opts) => node.handle(env, opts));
    const connection = await transport.dial(baseUrl);

    const envelope = await buildEnvelope("PING!", "session_g4", "req_g4", "msg_g4");
    await collect(connection.execute(envelope));
    await connection.close();

    const record = await sessionStore.get(sessionId);
    sessionStore.close();

    expect(record).not.toBeNull();
    expect(record!.sessionId).toBe(sessionId);
    expect(record!.recentMessages).toContainEqual({ role: "user", text: "PING!" });
  });
});

// ─── G7: Replay rejection ────────────────────────────────────────────────────

describe("G7 — replay rejection", () => {
  it("second execution of the same signed envelope yields MeshErrorCode.Replay", async () => {
    const nodeIdentity = await createIdentityFromSeed(NODE_SEED);
    const sessionStore = createSqliteSessionStore(tempDbPath());

    const node = createInProcessNode({
      identity: nodeIdentity,
      executor: createFakeExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore,
      clock: () => CLOCK,
    });

    const transport = createHttpPeerTransport();
    openTransports.push(transport);

    const { baseUrl } = await transport.listen((env, opts) => node.handle(env, opts));
    const connection = await transport.dial(baseUrl);

    // Build envelope with unique IDs for this test
    const envelope = await buildEnvelope("PING!", "session_g7", "req_g7", "msg_g7");

    // First execution succeeds
    const first = await collect(connection.execute(envelope));
    expect(first.at(-1)).toMatchObject({ type: "checkpoint" });

    // Second execution of the same envelope is rejected as replay
    const second = await collect(connection.execute(envelope));
    await connection.close();
    sessionStore.close();

    expect(second).toEqual([
      {
        requestId: asRequestId("req_g7"),
        sequence: 0,
        type: "failed",
        error: { code: MeshErrorCode.Replay, message: "duplicate message id" },
      },
    ]);
  });
});
