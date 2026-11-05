/**
 * Every request a node handles produces one content-free record for the admin
 * console: who, when, how long, which model, how many tokens, where it went,
 * and why it was refused, never what was said (invariant 9).
 */
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import type { InteractionRecord } from "@mesh/metrics";
import {
  canonicalBytes,
  computePolicyDigest,
  type DataPolicy,
  type Envelope,
  type PeerConnection,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { createFakeExecutor } from "@mesh/testing";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type ExecutionEvent,
  type InProcessNode,
} from "../src/index.js";

const NOW = 5_000_000;
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
let sequence = 0;

async function envelope(
  sender: IdentityProvider,
  prompt: string,
  options: { policy?: DataPolicy; expiresAtMs?: number } = {},
): Promise<Envelope> {
  sequence += 1;
  const policy = options.policy ?? { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: `msg_${sequence}`,
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: NOW,
    expiresAtMs: options.expiresAtMs ?? NOW + 60_000,
    nonce: `nonce_${sequence}`,
    sessionId: asSessionId(`session_${sequence}`),
    requestId: asRequestId(`req_${sequence}`),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt, policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

async function drain(source: AsyncIterable<ExecutionEvent>): Promise<ExecutionEvent[]> {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

const seed = (offset: number) => Uint8Array.from({ length: 32 }, (_, i) => i + offset);

async function setup(
  extra: Partial<Parameters<typeof createInProcessNode>[0]> = {},
): Promise<{ node: InProcessNode; records: InteractionRecord[]; client: IdentityProvider }> {
  const records: InteractionRecord[] = [];
  let tick = NOW;
  const node = createInProcessNode({
    identity: await createIdentityFromSeed(seed(1)),
    executor: createFakeExecutor({ usage: true, model: "fake-model" }),
    executorKind: "fake",
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    // Every reading moves time on 10ms, so every phase gets its own moment.
    clock: () => (tick += 10),
    onInteraction: (record) => records.push(record),
    ...extra,
  });
  return { node, records, client: await createIdentityFromSeed(seed(101)) };
}

describe("interaction records", () => {
  it("records a local request's model, usage, timings and placement", async () => {
    const { node, records, client } = await setup();
    const sent = await envelope(client, "one two three");

    await drain(node.handle(sent));

    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record).toMatchObject({
      requestId: sent.requestId,
      sessionId: sent.sessionId,
      sender: sent.sender,
      senderVerified: true,
      outcome: "completed",
      executor: "fake",
      model: "fake-model",
      inputTokens: 3,
      outputTokens: 3,
      usageSource: "executor",
      outputEvents: 3,
      placement: { mode: "local" },
    });
    expect(record!.errorCode).toBeUndefined();
    const { phases } = record!;
    expect(phases.admittedAtMs).toBeGreaterThan(record!.receivedAtMs);
    expect(phases.placedAtMs).toBeGreaterThanOrEqual(phases.admittedAtMs!);
    expect(phases.executorStartAtMs).toBeGreaterThanOrEqual(phases.placedAtMs!);
    expect(record!.firstTokenAtMs).toBeGreaterThan(phases.executorStartAtMs!);
    expect(phases.checkpointAtMs).toBeGreaterThan(record!.firstTokenAtMs!);
    expect(record!.finishedAtMs).toBeGreaterThan(phases.checkpointAtMs!);
  });

  it("records a refusal at admission, with an unverified sender", async () => {
    const { node, records, client } = await setup();

    await drain(node.handle(await envelope(client, "late", { expiresAtMs: NOW - 1 })));

    expect(records[0]).toMatchObject({
      outcome: "failed",
      errorCode: "EXPIRED",
      refusal: "admission",
      senderVerified: false,
      placement: { mode: "refused" },
    });
  });

  it("records a rate refusal by its reason code", async () => {
    const { node, records, client } = await setup({ maxRequestsPerMinutePerSender: 1 });

    await drain(node.handle(await envelope(client, "first")));
    await drain(node.handle(await envelope(client, "second")));

    expect(records.map((record) => record.refusal ?? "served")).toEqual(["served", "quota.rate"]);
    expect(records[1]).toMatchObject({ errorCode: "RESOURCE_EXCEEDED", placement: { mode: "refused" } });
  });

  it("records a forwarded request's peer, candidates and attempts, and labels its usage the peer's", async () => {
    const { node, records, client } = await setup({
      peers: [
        { baseUrl: "http://public.example", trustProfile: "public" },
        { baseUrl: "http://down.example", trustProfile: "owned" },
        { baseUrl: "http://owned.example", trustProfile: "owned" },
      ],
      dial: async (baseUrl): Promise<PeerConnection> => {
        if (baseUrl === "http://down.example") throw new Error("connection refused");
        return {
          async *execute(sent) {
            yield { requestId: sent.requestId, sequence: 0, type: "accepted" as const };
            yield { requestId: sent.requestId, sequence: 1, type: "token" as const, text: "hi" };
            yield {
              requestId: sent.requestId,
              sequence: 2,
              type: "usage" as const,
              inputTokens: 7,
              outputTokens: 1,
              model: "peer-model",
            };
            yield { requestId: sent.requestId, sequence: 3, type: "completed" as const };
          },
          async close() {},
        };
      },
    });

    await drain(
      node.handle(
        await envelope(client, "private brief", {
          policy: { localOnly: false, sensitivity: "private" },
        }),
      ),
    );

    expect(records[0]).toMatchObject({
      outcome: "completed",
      model: "peer-model",
      inputTokens: 7,
      usageSource: "peer",
      placement: {
        mode: "forwarded",
        peer: "http://owned.example",
        candidates: [
          { peer: "http://down.example", decision: "eligible" },
          { peer: "http://owned.example", decision: "eligible" },
          {
            peer: "http://public.example",
            decision: "excluded",
            reason: "trust: private work needs an owned peer, this one is public",
          },
        ],
        attempts: [
          { peer: "http://down.example", outcome: "dial-failed" },
          { peer: "http://owned.example", outcome: "served" },
        ],
      },
    });
  });

  it("records a stream the caller abandoned as not completed", async () => {
    const { node, records, client } = await setup();

    for await (const event of node.handle(await envelope(client, "one two three"))) {
      if (event.type === "token") break;
    }

    expect(records[0]).toMatchObject({ outcome: "failed", errorCode: "ABANDONED" });
  });

  it("keeps serving when the observer throws", async () => {
    const { node, client } = await setup({
      onInteraction: () => {
        throw new Error("metrics broke");
      },
    });

    const events = await drain(node.handle(await envelope(client, "PING!")));

    expect(events.some((event) => event.type === "completed")).toBe(true);
  });

  it("never puts the prompt or the output in a record", async () => {
    const { node, records, client } = await setup();
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z]{12,24}$/),
        fc.stringMatching(/^[a-z]{12,24}$/),
        async (first, second) => {
          records.length = 0;
          await drain(node.handle(await envelope(client, `${first} ${second}`)));
          const serialized = JSON.stringify(records);
          // The fake executor echoes the prompt back as its output, so this
          // covers both what was asked and what was answered.
          expect(serialized).not.toContain(first);
          expect(serialized).not.toContain(second);
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("live limits", () => {
  it("applies a lowered rate to the next request, without a restart", async () => {
    const { node, client } = await setup();
    expect(node.limits()).toMatchObject({ maxRequestsPerMinutePerSender: 120 });

    await drain(node.handle(await envelope(client, "before")));
    node.setLimits({ maxRequestsPerMinutePerSender: 1 });
    const allowed = await drain(node.handle(await envelope(client, "after one")));
    const refused = await drain(node.handle(await envelope(client, "after two")));

    expect(allowed.some((event) => event.type === "completed")).toBe(true);
    expect(refused.at(-1)).toMatchObject({ type: "failed", error: { code: "RESOURCE_EXCEEDED" } });
  });

  it("denies a sender added to the deny list while running", async () => {
    const { node, client } = await setup();

    node.setLimits({ deniedSenders: [await client.getNodeId()] });
    const events = await drain(node.handle(await envelope(client, "hello")));

    expect(events.at(-1)).toMatchObject({ type: "failed", error: { code: "POLICY_DENY" } });
  });

  it("refuses a limit that is not a non-negative integer", async () => {
    const { node } = await setup();

    expect(() => node.setLimits({ maxConcurrentPerSender: -1 })).toThrow(
      "maxConcurrentPerSender must be a non-negative integer",
    );
    expect(() => node.setLimits({ maxRequestsPerMinutePerSender: 1.5 })).toThrow(
      "maxRequestsPerMinutePerSender must be a non-negative integer",
    );
  });

  it("reports what it is holding", async () => {
    const { node, client } = await setup();

    await drain(node.handle(await envelope(client, "hello there")));

    expect(node.stats()).toEqual({
      cachedSessions: 1,
      cachedRequests: 1,
      inFlight: 0,
      sendersInFlight: 0,
    });
  });
});
