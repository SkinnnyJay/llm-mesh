import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { createInProcessNode, createMemoryReplayMemory } from "@mesh/node-core";
import {
  buildSignableEnvelope,
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type IncomingExecuteHandler,
  type PeerTransport,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { createFakeExecutor } from "@mesh/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpPeerTransport } from "../src/index.js";

const CLOCK = 1_000;
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);

const openTransports: PeerTransport[] = [];

afterEach(async () => {
  while (openTransports.length > 0) {
    await openTransports.pop()!.close();
  }
});

function track(transport: PeerTransport): PeerTransport {
  openTransports.push(transport);
  return transport;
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
  requestId = "req_h1",
  messageId = "msg_h1",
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
    expiresAtMs: CLOCK + 60_000,
    nonce: `nonce_${messageId}`,
    sessionId: asSessionId("session_h1"),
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

async function makeNodeHandler(): Promise<IncomingExecuteHandler> {
  const node = createInProcessNode({
    identity: await createIdentityFromSeed(NODE_SEED),
    executor: createFakeExecutor(),
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => CLOCK,
  });
  return (envelope, options) => node.handle(envelope, options);
}

describe("createHttpPeerTransport", () => {
  it("serves GET /health with { ok: true, nodeId: 'unknown' } when no nodeId given", async () => {
    const transport = track(createHttpPeerTransport());
    const { baseUrl } = await transport.listen(async function* () {});

    const response = await fetch(`${baseUrl}/health`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, nodeId: "unknown" });
  });

  it("serves GET /health with provided nodeId", async () => {
    const identity = await createIdentityFromSeed(NODE_SEED);
    const expectedNodeId = await identity.getNodeId();
    const transport = track(createHttpPeerTransport({ nodeId: expectedNodeId }));
    const { baseUrl } = await transport.listen(async function* () {});

    const response = await fetch(`${baseUrl}/health`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, nodeId: expectedNodeId });
  });

  it("streams PING! to PONG! over HTTP/SSE via a real node", async () => {
    const transport = track(createHttpPeerTransport());
    const { baseUrl } = await transport.listen(await makeNodeHandler());
    const connection = await transport.dial(baseUrl);

    const envelope = await buildEnvelope("PING!");
    const events = await collect(connection.execute(envelope));

    expect(events).toMatchObject([
      { requestId: "req_h1", sequence: 0, type: "accepted" },
      { requestId: "req_h1", sequence: 1, type: "token", text: "PONG!" },
      { requestId: "req_h1", sequence: 2, type: "completed" },
      { requestId: "req_h1", sequence: 3, type: "checkpoint" },
    ]);

    await connection.close();
  });

  it("sends resumeFromSequence as Last-Event-ID and streams only later events", async () => {
    const seen: Array<number | undefined> = [];
    const handler: IncomingExecuteHandler = async function* (envelope, options) {
      seen.push(options?.resumeFromSequence);
      const all: ExecutionEvent[] = [
        { requestId: envelope.requestId, sequence: 0, type: "accepted" },
        { requestId: envelope.requestId, sequence: 1, type: "token", text: "PONG!" },
        { requestId: envelope.requestId, sequence: 2, type: "completed" },
      ];
      for (const event of all) {
        if (options?.resumeFromSequence === undefined || event.sequence > options.resumeFromSequence) {
          yield event;
        }
      }
    };

    const transport = track(createHttpPeerTransport());
    const { baseUrl } = await transport.listen(handler);
    const connection = await transport.dial(baseUrl);

    const envelope = await buildEnvelope("PING!");
    const events = await collect(connection.execute(envelope, { resumeFromSequence: 0 }));

    expect(seen).toEqual([0]);
    expect(events).toEqual([
      { requestId: "req_h1", sequence: 1, type: "token", text: "PONG!" },
      { requestId: "req_h1", sequence: 2, type: "completed" },
    ]);

    await connection.close();
  });

  it("rejects a malformed envelope with 400 and never calls the handler", async () => {
    let called = false;
    const transport = track(createHttpPeerTransport());
    const { baseUrl } = await transport.listen(async function* () {
      called = true;
    });

    const raw = await fetch(`${baseUrl}/v1/execute`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ protocol: "mesh/1" }),
    });
    expect(raw.status).toBe(400);
    await raw.body?.cancel();

    const connection = await transport.dial(baseUrl);
    await expect(
      collect(connection.execute({ protocol: "mesh/1" } as unknown as Envelope)),
    ).rejects.toThrow(/400/);

    expect(called).toBe(false);
    await connection.close();
  });

  it("aborts the handler signal when the client cancels mid-stream", async () => {
    let aborted = false;
    const handler: IncomingExecuteHandler = async function* (envelope, options) {
      yield { requestId: envelope.requestId, sequence: 0, type: "accepted" };
      await new Promise<void>((resolve) => {
        if (options?.signal === undefined || options.signal.aborted) {
          aborted = options?.signal?.aborted ?? false;
          resolve();
          return;
        }
        options.signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        });
      });
    };

    const transport = track(createHttpPeerTransport());
    const { baseUrl } = await transport.listen(handler);
    const connection = await transport.dial(baseUrl);

    const controller = new AbortController();
    const envelope = await buildEnvelope("PING!");
    const stream = connection.execute(envelope, { signal: controller.signal });
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toEqual({ requestId: "req_h1", sequence: 0, type: "accepted" });

    controller.abort();
    await iterator.return?.(undefined);

    await expect.poll(() => aborted).toBe(true);
    await connection.close();
  });

  it("stops serving after close()", async () => {
    const transport = createHttpPeerTransport();
    const { baseUrl } = await transport.listen(async function* () {});
    await expect(fetch(`${baseUrl}/health`)).resolves.toBeDefined();

    await transport.close();

    await expect(fetch(`${baseUrl}/health`)).rejects.toThrow();
  });

  it("serves GET /v1/capabilities with the provided capabilities object", async () => {
    const caps = {
      protocol: "mesh/1" as const,
      nodeId: "node_test123",
      executors: ["fake" as const],
      trustProfile: "owned" as const,
    };
    const transport = track(
      createHttpPeerTransport({ getCapabilities: () => caps }),
    );
    const { baseUrl } = await transport.listen(async function* () {});

    const response = await fetch(`${baseUrl}/v1/capabilities`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(caps);
  });

  it("returns 404 for GET /v1/capabilities when getCapabilities is not provided", async () => {
    const transport = track(createHttpPeerTransport());
    const { baseUrl } = await transport.listen(async function* () {});

    const response = await fetch(`${baseUrl}/v1/capabilities`);

    expect(response.status).toBe(404);
    await response.body?.cancel();
  });
});
