/**
 * M3 layer gate — proves static two-node placement:
 *   client → Node A (gateway, admits + forwards) → Node B (worker, executes)
 *
 * T3: B's executor runs, A's does not
 * T4: streamed tokens reach the client intact through the forward
 * T5: replay is still enforced at the gateway
 */

import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "@mesh/node-core";
import {
  buildSignableEnvelope,
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type PeerTransport,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { createFakeExecutor } from "@mesh/testing";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { afterEach, describe, expect, it } from "vitest";

const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const GATEWAY_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 201);
const WORKER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 301);

// Frozen clock so envelopes never expire
const CLOCK = 1_000;
const EXPIRES = CLOCK + 60_000;

const openTransports: PeerTransport[] = [];

afterEach(async () => {
  while (openTransports.length > 0) {
    await openTransports.pop()!.close();
  }
});

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
}

async function buildEnvelope(
  prompt: string,
  sessionId: string,
  requestId: string,
  messageId: string,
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
  const signature = await senderIdentity.sign(canonicalBytes(buildSignableEnvelope(base)));
  return { ...base, signature: hex(signature) };
}

interface MeshNodeUnderTest {
  readonly baseUrl: string;
  /** How many times this node's own executor was invoked. */
  runs(): number;
}

async function startMeshNode(
  seed: Uint8Array,
  peers: readonly string[] = [],
): Promise<MeshNodeUnderTest> {
  const fake = createFakeExecutor();
  let runs = 0;
  const executor: Executor = {
    execute(request) {
      runs += 1;
      return fake.execute(request);
    },
  };

  const transport = createHttpPeerTransport();
  openTransports.push(transport);

  const node = createInProcessNode({
    identity: await createIdentityFromSeed(seed),
    executor,
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => CLOCK,
    peers: peers.map((baseUrl) => ({ baseUrl })),
    dial: (baseUrl) => transport.dial(baseUrl),
  });

  const { baseUrl } = await transport.listen((env, opts) => node.handle(env, opts));
  return { baseUrl, runs: () => runs };
}

async function executeAgainst(baseUrl: string, envelope: Envelope): Promise<ExecutionEvent[]> {
  const transport = createHttpPeerTransport();
  openTransports.push(transport);
  const connection = await transport.dial(baseUrl);
  return collect(connection.execute(envelope));
}

// ─── T3/T4: A routes, B executes, tokens survive the hop ────────────────────

describe("T3/T4 — client → gateway A → worker B", () => {
  it("executes on the worker and streams PONG! back through the gateway", async () => {
    const worker = await startMeshNode(WORKER_SEED);
    const gateway = await startMeshNode(GATEWAY_SEED, [worker.baseUrl]);

    const envelope = await buildEnvelope("PING!", "session_m3", "req_m3", "msg_m3");
    const events = await executeAgainst(gateway.baseUrl, envelope);

    expect(events).toEqual([
      { requestId: asRequestId("req_m3"), sequence: 0, type: "accepted" },
      { requestId: asRequestId("req_m3"), sequence: 1, type: "token", text: "PONG!" },
      { requestId: asRequestId("req_m3"), sequence: 2, type: "completed" },
    ]);
    expect(worker.runs()).toBe(1);
    expect(gateway.runs()).toBe(0);
  });
});

// ─── T5: replay still enforced at the gateway ───────────────────────────────

describe("T5 — replay rejection survives forwarding", () => {
  it("rejects a duplicate envelope at the gateway without re-running the worker", async () => {
    const worker = await startMeshNode(WORKER_SEED);
    const gateway = await startMeshNode(GATEWAY_SEED, [worker.baseUrl]);

    const envelope = await buildEnvelope("PING!", "session_m3r", "req_m3r", "msg_m3r");
    const first = await executeAgainst(gateway.baseUrl, envelope);
    expect(first.at(-1)).toMatchObject({ type: "completed" });

    const second = await executeAgainst(gateway.baseUrl, envelope);

    expect(second).toEqual([
      {
        requestId: asRequestId("req_m3r"),
        sequence: 0,
        type: "failed",
        error: { code: MeshErrorCode.Replay, message: "duplicate message id" },
      },
    ]);
    expect(worker.runs()).toBe(1);
  });
});

// ─── Regression: a node without peers still executes locally ────────────────

describe("no peers — local execution regression", () => {
  it("runs its own executor when no peer is configured", async () => {
    const solo = await startMeshNode(GATEWAY_SEED);

    const envelope = await buildEnvelope("PING!", "session_m3s", "req_m3s", "msg_m3s");
    const events = await executeAgainst(solo.baseUrl, envelope);

    expect(events.filter((event) => event.type === "token").map((event) => event.text)).toEqual([
      "PONG!",
    ]);
    expect(solo.runs()).toBe(1);
  });
});
