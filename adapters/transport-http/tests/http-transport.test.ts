import { asRequestId, asSessionId, MeshErrorCode } from "@mesh/domain";
import { createServer } from "node:http";
import { createIdentityFromSeed } from "@mesh/identity";
import { createInProcessNode, createMemoryReplayMemory } from "@mesh/node-core";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type SignableEnvelope,
  type ExecutionEvent,
  type IncomingExecuteHandler,
  type PeerTransport,
  PeerRefusedError,
  PublicMeshErrorSchema,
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
  const base: SignableEnvelope = {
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
  };
  const signature = await senderIdentity.sign(
    canonicalBytes(base),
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
    // The rejection body must be a protocol-legal PublicMeshError: a peer in
    // another language validates it against this schema (invariant 10).
    const rejection = (await raw.json()) as { error: unknown };
    expect(PublicMeshErrorSchema.safeParse(rejection.error).success).toBe(true);

    const connection = await transport.dial(baseUrl);
    // A refusal must reach the caller as the peer's own code, not an opaque
    // status: a forwarding node routes around a refusal and gives up on a
    // dead peer, and it can only tell them apart from this.
    const refusal = await collect(
      connection.execute({ protocol: "mesh/1" } as unknown as Envelope),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(PeerRefusedError);
    expect((refusal as PeerRefusedError).error.code).toBe(
      MeshErrorCode.SchemaInvalid,
    );
    expect((refusal as PeerRefusedError).status).toBe(400);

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

  it("rejects execution beyond the inbound concurrency limit before invoking the handler", async () => {
    let started = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler: IncomingExecuteHandler = async function* (envelope) {
      started += 1;
      yield { requestId: envelope.requestId, sequence: 0, type: "accepted" };
      await blocked;
    };
    const transport = track(
      createHttpPeerTransport({
        maxConcurrentExecutions: 1,
      }),
    );
    const { baseUrl } = await transport.listen(handler);
    const first = await transport.dial(baseUrl);
    const firstIterator = first
      .execute(await buildEnvelope("first", "req_first", "msg_first"))[Symbol.asyncIterator]();
    await expect(firstIterator.next()).resolves.toMatchObject({
      value: { type: "accepted" },
    });

    const response = await fetch(`${baseUrl}/v1/execute`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(await buildEnvelope("second", "req_second", "msg_second")),
    });

    expect(response.status).toBe(503);
    expect(started).toBe(1);
    await response.body?.cancel();
    release();
    await firstIterator.return?.();
    await first.close();
  });

  it("aborts a stalled execution at its configured deadline", async () => {
    let aborted = false;
    const handler: IncomingExecuteHandler = async function* (envelope, options) {
      // An already-aborted signal never emits "abort", and this handler is a
      // lazy generator: with a 20ms deadline the timer can fire before the body
      // runs at all. Checking `aborted` first is the contract for consuming an
      // AbortSignal, and skipping it made this test fail as "expected false to
      // be true" rather than catching anything about the transport.
      const abortedPromise = new Promise<void>((resolve) => {
        if (options?.signal?.aborted === true) {
          aborted = true;
          resolve();
          return;
        }
        options?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true },
        );
      });
      yield { requestId: envelope.requestId, sequence: 0, type: "accepted" };
      await abortedPromise;
    };
    const transport = track(
      createHttpPeerTransport({ executionTimeoutMs: 20 }),
    );
    const { baseUrl } = await transport.listen(handler);
    const connection = await transport.dial(baseUrl);

    await expect(
      collect(connection.execute(await buildEnvelope("deadline", "req_deadline", "msg_deadline"))),
    ).rejects.toThrow(/timeout/i);
    // The assertion is that the deadline aborts the handler at all, not how
    // fast. The default 1s poll budget is a throughput measurement on a loaded
    // machine, which is what made this flake in CI-like conditions.
    await expect.poll(() => aborted, { timeout: 15_000 }).toBe(true);
    await connection.close();
  });

  it("rejects an unterminated SSE frame that exceeds the peer buffer budget", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${"x".repeat(300_000)}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a TCP address");
    }
    const connection = await createHttpPeerTransport().dial(
      `http://127.0.0.1:${address.port}`,
    );

    try {
      await expect(
        collect(connection.execute(await buildEnvelope("malformed", "req_malformed", "msg_malformed"))),
      ).rejects.toThrow(/SSE frame exceeds/);
    } finally {
      await connection.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
  });

  it("rejects a valid-looking SSE response that exceeds the total peer budget", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (let sequence = 0; sequence < 17; sequence += 1) {
        response.write(
          `data: ${JSON.stringify({
            requestId: "req_total_budget",
            sequence,
            type: "token",
            text: "x".repeat(65_536),
          })}\n\n`,
        );
      }
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a TCP address");
    }
    const connection = await createHttpPeerTransport().dial(
      `http://127.0.0.1:${address.port}`,
    );

    try {
      await expect(
        collect(connection.execute(await buildEnvelope("too much", "req_total_budget", "msg_total_budget"))),
      ).rejects.toThrow(/SSE response exceeds/);
    } finally {
      await connection.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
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

  // getStats was the last hook the transport forwards with no test, which is
  // how a dropped line in the old hand-written mapping could have gone unseen.
  it("serves GET /v1/stats with the provided stats object", async () => {
    const stats = { nodeId: "node_test123", sessionCount: 2, peerCount: 1 };
    const transport = track(createHttpPeerTransport({ getStats: () => stats }));
    const { baseUrl } = await transport.listen(async function* () {});

    const response = await fetch(`${baseUrl}/v1/stats`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(stats);
  });

  it("returns 404 for GET /v1/capabilities when getCapabilities is not provided", async () => {
    const transport = track(createHttpPeerTransport());
    const { baseUrl } = await transport.listen(async function* () {});

    const response = await fetch(`${baseUrl}/v1/capabilities`);

    expect(response.status).toBe(404);
    await response.body?.cancel();
  });
});
