/**
 * Resume serves output this node already produced. Whose output it was is a
 * separate question from whether the caller is admitted, and `requestId` is
 * chosen by the sender — so it cannot be the only thing the cache is keyed on.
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
const AUTHOR_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);
const STRANGER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 151);
const SHARED_REQUEST_ID = "request_shared";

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
    sessionId: asSessionId("session_resume"),
    // The sender picks this, so anyone can name someone else's request.
    requestId: asRequestId(SHARED_REQUEST_ID),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "secret", policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

/**
 * Names each run, so a cache hit is distinguishable from a fresh execution.
 * With a fixed reply the two are identical from the outside, and the test
 * would have proved nothing.
 */
function countingExecutor(): Executor {
  let runs = 0;
  return {
    async *execute(request) {
      runs += 1;
      const text = `run-${runs}`;
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      yield { requestId: request.requestId, sequence: 1, type: "token", text };
      yield { requestId: request.requestId, sequence: 2, type: "completed" };
    },
  };
}

async function collect(source: AsyncIterable<ExecutionEvent>) {
  const events: ExecutionEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

describe("resume is bound to the sender whose output it is", () => {
  it("does not serve one sender's cached output to another", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: countingExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    const author = await createIdentityFromSeed(AUTHOR_SEED);
    const produced = await collect(node.handle(await envelopeFrom(author, "msg_author")));
    expect(
      produced.filter((event) => event.type === "token").map((event) => event.text),
    ).toEqual(["run-1"]);

    // A different principal, its own valid signature, naming the same request.
    const stranger = await createIdentityFromSeed(STRANGER_SEED);
    const replayed = await collect(
      node.handle(await envelopeFrom(stranger, "msg_stranger"), {
        resumeFromSequence: 0,
      }),
    );

    // The stranger may be served by executing afresh; what it must never get
    // is the run the author paid for.
    expect(
      replayed.some((event) => event.type === "token" && event.text === "run-1"),
    ).toBe(false);
  });

  it("still lets the original sender resume its own output", async () => {
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(NODE_SEED),
      executor: countingExecutor(),
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
    });

    const author = await createIdentityFromSeed(AUTHOR_SEED);
    await collect(node.handle(await envelopeFrom(author, "msg_one")));

    const resumed = await collect(
      node.handle(await envelopeFrom(author, "msg_one"), { resumeFromSequence: 0 }),
    );

    // Resume is what makes a dropped connection recoverable without
    // re-executing, so the legitimate case has to keep working.
    // Served from cache, not re-executed: the same run the author already saw.
    expect(
      resumed.filter((event) => event.type === "token").map((event) => event.text),
    ).toEqual(["run-1"]);
    expect(
      resumed.some(
        (event) =>
          event.type === "failed" && event.error.code === MeshErrorCode.Replay,
      ),
    ).toBe(false);
  });
});
