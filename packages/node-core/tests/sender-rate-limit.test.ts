/**
 * How much of a node one sender may use over time.
 *
 * The concurrency cap bounds requests in flight and says nothing about volume:
 * a principal that waits for each answer before sending the next never trips
 * it, however many it sends. Grants decide who may spend a node; this decides
 * how fast.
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
  DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER,
  type Executor,
} from "../src/index.js";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const OTHER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 151);

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

const echo: Executor = {
  async *execute(request) {
    yield { requestId: request.requestId, sequence: 0, type: "accepted" };
    yield { requestId: request.requestId, sequence: 1, type: "completed" };
  },
};

async function envelopeFrom(
  sender: IdentityProvider,
  n: number,
  now: number,
): Promise<Envelope> {
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${n}_${now}`,
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: now,
    expiresAtMs: now + 60_000,
    nonce: `nonce_${n}_${now}`,
    sessionId: asSessionId(`session_${n}`),
    requestId: asRequestId(`req_${n}_${now}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "ping", policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

/** A clock the test moves by hand, so no case waits on real time. */
function fakeClock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function nodeWith(clock: () => number, perMinute?: number) {
  return createInProcessNode({
    identity: await createIdentityFromSeed(NODE_SEED),
    executor: echo,
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock,
    maxConcurrentPerSender: 0,
    ...(perMinute === undefined ? {} : { maxRequestsPerMinutePerSender: perMinute }),
  });
}

async function drain(source: AsyncIterable<ExecutionEvent>) {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function refused(events: ExecutionEvent[]): boolean {
  return events.some(
    (event) =>
      event.type === "failed" && event.error.code === MeshErrorCode.ResourceExceeded,
  );
}

describe("per-sender rate limit", () => {
  it("refuses a sender past its allowance in the window", async () => {
    const clock = fakeClock();
    const node = await nodeWith(clock.now, 3);
    const client = await createIdentityFromSeed(CLIENT_SEED);

    for (let i = 0; i < 3; i += 1) {
      expect(refused(await drain(node.handle(await envelopeFrom(client, i, clock.now()))))).toBe(
        false,
      );
    }

    // Sequential, so the concurrency cap never sees more than one in flight —
    // only a volume bound can refuse this.
    expect(refused(await drain(node.handle(await envelopeFrom(client, 3, clock.now()))))).toBe(
      true,
    );
  });

  it("lets the allowance refill as time passes", async () => {
    const clock = fakeClock();
    const node = await nodeWith(clock.now, 6);
    const client = await createIdentityFromSeed(CLIENT_SEED);

    for (let i = 0; i < 6; i += 1) {
      await drain(node.handle(await envelopeFrom(client, i, clock.now())));
    }
    expect(refused(await drain(node.handle(await envelopeFrom(client, 6, clock.now()))))).toBe(
      true,
    );

    clock.advance(30_000); // half a window at six per minute: three back
    expect(refused(await drain(node.handle(await envelopeFrom(client, 7, clock.now()))))).toBe(
      false,
    );
  });

  it("meters each sender separately", async () => {
    const clock = fakeClock();
    const node = await nodeWith(clock.now, 2);
    const client = await createIdentityFromSeed(CLIENT_SEED);
    const other = await createIdentityFromSeed(OTHER_SEED);

    for (let i = 0; i < 3; i += 1) {
      await drain(node.handle(await envelopeFrom(client, i, clock.now())));
    }

    // One sender exhausting itself must not spend anyone else's allowance.
    expect(refused(await drain(node.handle(await envelopeFrom(other, 9, clock.now()))))).toBe(
      false,
    );
  });

  it("treats 0 as no limit", async () => {
    const clock = fakeClock();
    const node = await nodeWith(clock.now, 0);
    const client = await createIdentityFromSeed(CLIENT_SEED);

    for (let i = 0; i < 40; i += 1) {
      expect(refused(await drain(node.handle(await envelopeFrom(client, i, clock.now()))))).toBe(
        false,
      );
    }
  });

  it("defaults to a limit generous enough for a conversation", async () => {
    // A person chatting sends a handful of turns a minute. The default has to
    // be invisible to them and still bound a flood.
    const clock = fakeClock();
    const node = await nodeWith(clock.now);
    const client = await createIdentityFromSeed(CLIENT_SEED);

    expect(DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER).toBeGreaterThanOrEqual(60);
    for (let i = 0; i < 30; i += 1) {
      expect(refused(await drain(node.handle(await envelopeFrom(client, i, clock.now()))))).toBe(
        false,
      );
    }
  });

  it("lets a refused envelope be retried once the allowance refills", async () => {
    // A refusal for volume must not use up the message id, or the sender has
    // to re-sign a request that never ran.
    const clock = fakeClock();
    const node = await nodeWith(clock.now, 1);
    const client = await createIdentityFromSeed(CLIENT_SEED);
    await drain(node.handle(await envelopeFrom(client, 1, clock.now())));
    const retried = await envelopeFrom(client, 2, clock.now());

    expect(refused(await drain(node.handle(retried)))).toBe(true);
    clock.advance(60_000);
    const events = await drain(node.handle(retried));

    expect(events.some((event) => event.type === "completed")).toBe(true);
  });
});
