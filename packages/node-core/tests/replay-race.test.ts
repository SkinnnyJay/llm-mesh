/**
 * Replay protection under concurrency.
 *
 * Admission checks replay memory early and the node records the message id
 * later, after the rate limit and the in-flight cap. Copies of one envelope
 * arriving together all pass the early check before any of them is recorded,
 * so the recording has to be the step that decides.
 */
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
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

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

async function signedEnvelope(): Promise<Envelope> {
  const sender = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 1),
  );
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: "message_once",
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    nonce: "nonce_once",
    sessionId: asSessionId("session_once"),
    requestId: asRequestId("request_once"),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: "PING", policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

async function drain(events: AsyncIterable<ExecutionEvent>): Promise<ExecutionEvent[]> {
  const out: ExecutionEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("replay protection under concurrency", () => {
  it("executes one envelope once, however many copies arrive together", async () => {
    let executions = 0;
    const executor: Executor = {
      async *execute(request) {
        executions += 1;
        yield { requestId: request.requestId, sequence: 0, type: "token", text: "PONG" };
      },
    };
    const node = createInProcessNode({
      identity: await createIdentityFromSeed(
        Uint8Array.from({ length: 32 }, (_, index) => index + 101),
      ),
      executor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      maxConcurrentPerSender: 64,
    });
    const envelope = await signedEnvelope();

    const results = await Promise.all(
      Array.from({ length: 20 }, () => drain(node.handle(envelope))),
    );

    expect(executions).toBe(1);
    const replays = results.filter((events) =>
      events.some((event) => event.type === "failed" && event.error.code === "REPLAY"),
    );
    expect(replays).toHaveLength(19);
  });
});
