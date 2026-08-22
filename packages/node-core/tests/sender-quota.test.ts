/**
 * Per-sender concurrency. Grants decide who may spend this node; nothing in
 * them decides how much, and the transport's own cap is per node — so without
 * this one authorized principal can hold every slot.
 */
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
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
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const OTHER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 151);

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function envelopeFrom(
  sender: IdentityProvider,
  messageId: string,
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
    sessionId: asSessionId(`session_${messageId}`),
    requestId: asRequestId(`req_${messageId}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "PING!", policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

/** An executor that parks until released, so requests can be held in flight. */
function blockingExecutor() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const executor: Executor = {
    async *execute(request) {
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      await gate;
      yield { requestId: request.requestId, sequence: 1, type: "completed" };
    },
  };
  return { executor, release: () => release() };
}

async function nodeWith(executor: Executor, maxConcurrentPerSender?: number) {
  return createInProcessNode({
    identity: await createIdentityFromSeed(NODE_SEED),
    executor,
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => 1_000,
    ...(maxConcurrentPerSender === undefined ? {} : { maxConcurrentPerSender }),
  });
}

/**
 * Starts a request and returns once it has yielded its first event, so a
 * caller can inspect whether it was admitted without draining a stream that
 * cannot finish until the executor is released.
 */
async function startInFlight(
  node: ReturnType<typeof createInProcessNode>,
  envelope: Envelope,
): Promise<{ first: ExecutionEvent | undefined; done: Promise<ExecutionEvent[]> }> {
  const iterator = node.handle(envelope)[Symbol.asyncIterator]();
  const collected: ExecutionEvent[] = [];
  const opening = await iterator.next();
  if (!opening.done) collected.push(opening.value);
  const done = (async () => {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return collected;
      collected.push(next.value);
    }
  })();
  return { first: opening.done ? undefined : opening.value, done };
}

describe("per-sender concurrency", () => {
  it("refuses a sender past its cap while letting another sender through", async () => {
    const { executor, release } = blockingExecutor();
    const node = await nodeWith(executor, 1);
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const other = await createIdentityFromSeed(OTHER_SEED);

    const held = await startInFlight(node, await envelopeFrom(client, "m1"));

    const events: ExecutionEvent[] = [];
    for await (const event of node.handle(await envelopeFrom(client, "m2"))) {
      events.push(event);
    }
    expect(events.at(-1)).toMatchObject({
      type: "failed",
      error: { code: MeshErrorCode.ResourceExceeded },
    });

    // A different principal is unaffected while the first is still held: the
    // cap is per sender, not a second global limit wearing a different name.
    // Only the opening event is inspected — draining would wait on the same
    // executor the first request is holding.
    const otherHeld = await startInFlight(node, await envelopeFrom(other, "m3"));
    expect(otherHeld.first).toMatchObject({ type: "accepted" });

    release();
    await Promise.all([held.done, otherHeld.done]);
  });

  it("returns the slot once a request finishes", async () => {
    const { executor, release } = blockingExecutor();
    const node = await nodeWith(executor, 1);
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const held = await startInFlight(node, await envelopeFrom(client, "m1"));
    release();
    await held.done;

    const events: ExecutionEvent[] = [];
    for await (const event of node.handle(await envelopeFrom(client, "m2"))) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "failed")).toBe(false);
  });

  it("treats a cap of 0 as no cap", async () => {
    const { executor, release } = blockingExecutor();
    const node = await nodeWith(executor, 0);
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const first = await startInFlight(node, await envelopeFrom(client, "m1"));
    const second = await startInFlight(node, await envelopeFrom(client, "m2"));

    release();
    const [a, b] = await Promise.all([first.done, second.done]);
    expect(a.some((event) => event.type === "failed")).toBe(false);
    expect(b.some((event) => event.type === "failed")).toBe(false);
  });
});

describe("the slot is returned however the request ends", () => {
  it("releases when the consumer abandons the stream early", async () => {
    // A client that hangs up mid-stream is ordinary, not exceptional. If the
    // slot leaked here, a node would throttle a sender for requests nobody is
    // waiting on any more — a self-inflicted denial of service that only
    // appears under real traffic.
    const { executor, release } = blockingExecutor();
    const node = await nodeWith(executor, 1);
    const client = await createIdentityFromSeed(CLIENT_SEED);

    const iterator = node.handle(await envelopeFrom(client, "m1"))[
      Symbol.asyncIterator
    ]();
    await iterator.next();
    await iterator.return?.(undefined);

    release();
    const after: ExecutionEvent[] = [];
    for await (const event of node.handle(await envelopeFrom(client, "m2"))) {
      after.push(event);
    }

    expect(after.some((event) => event.type === "failed")).toBe(false);
  });

  it("releases when the executor throws", async () => {
    const exploding: Executor = {
      // eslint-disable-next-line require-yield
      async *execute() {
        throw new Error("executor exploded");
      },
    };
    const node = await nodeWith(exploding, 1);
    const client = await createIdentityFromSeed(CLIENT_SEED);

    await collectQuietly(node.handle(await envelopeFrom(client, "m1")));
    const after = await collectQuietly(node.handle(await envelopeFrom(client, "m2")));

    // Whatever the second request does, it must not be refused for capacity a
    // failed request never gave back.
    expect(
      after.some(
        (event) =>
          event.type === "failed" &&
          event.error.code === MeshErrorCode.ResourceExceeded,
      ),
    ).toBe(false);
  });

  it("releases when a denial happens after the slot is claimed", async () => {
    const { executor, release } = blockingExecutor();
    const node = await nodeWith(executor, 1);
    const client = await createIdentityFromSeed(CLIENT_SEED);

    // Same message id twice: the second is refused as a replay, from inside
    // the window where a slot is held.
    const envelope = await envelopeFrom(client, "m1");
    const held = await startInFlight(node, envelope);
    await collectQuietly(node.handle(envelope));
    release();
    await held.done;

    const after = await collectQuietly(node.handle(await envelopeFrom(client, "m2")));
    expect(
      after.some(
        (event) =>
          event.type === "failed" &&
          event.error.code === MeshErrorCode.ResourceExceeded,
      ),
    ).toBe(false);
  });
});

async function collectQuietly(
  source: AsyncIterable<ExecutionEvent>,
): Promise<ExecutionEvent[]> {
  const events: ExecutionEvent[] = [];
  try {
    for await (const event of source) events.push(event);
  } catch {
    // The node reports executor failure as an event; a throw is also fine.
  }
  return events;
}
