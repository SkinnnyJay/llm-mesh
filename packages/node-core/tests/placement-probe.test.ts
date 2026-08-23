/**
 * The other half of executor-aware placement: a node has to actually ask its
 * peers what they run, or the routing rule is a pure function nothing calls.
 * This exercises the forwarding path end to end — probe, prefer, forward.
 */
import { asRequestId, asSessionId } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type PeerConnection,
  type SignableEnvelope,
} from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import { describe, expect, it } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "../src/index.js";

const OLLAMA = "http://127.0.0.1:8788";
const FAKE = "http://127.0.0.1:8789";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

async function signedEnvelope(options: {
  executor?: string;
  messageId?: string;
  requestId?: string;
}): Promise<Envelope> {
  const sender = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 1),
  );
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: options.messageId ?? "message_1",
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    nonce: `nonce_${options.messageId ?? "message_1"}`,
    sessionId: asSessionId("session_1"),
    requestId: asRequestId(options.requestId ?? "request_1"),
    policyDigest: await computePolicyDigest(policy),
    payload: {
      prompt: "PING",
      policy,
      ...(options.executor === undefined ? {} : { executor: options.executor }),
    },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

const localExecutor: Executor = {
  async *execute(request) {
    yield { requestId: request.requestId, sequence: 0, type: "token", text: "local" };
  },
};

async function nodeWithPeers(options: {
  peerExecutors?: (baseUrl: string) => Promise<readonly string[] | undefined>;
  dialed: string[];
}): Promise<ReturnType<typeof createInProcessNode>> {
  const identity = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 101),
  );
  return createInProcessNode({
    identity,
    executor: localExecutor,
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: () => 1_000,
    peers: [{ baseUrl: OLLAMA }, { baseUrl: FAKE }],
    ...(options.peerExecutors === undefined
      ? {}
      : { peerExecutors: options.peerExecutors }),
    dial: async (baseUrl): Promise<PeerConnection> => {
      options.dialed.push(baseUrl);
      return {
        async *execute(envelope) {
          yield {
            requestId: envelope.requestId,
            sequence: 0,
            type: "accepted" as const,
          };
          yield {
            requestId: envelope.requestId,
            sequence: 1,
            type: "completed" as const,
          };
        },
        async close() {},
      };
    },
  });
}

async function drain(events: AsyncIterable<ExecutionEvent>): Promise<void> {
  for await (const _event of events) {
    // The routing decision is what is under test, not the transcript.
  }
}

describe("a node routing by what its peers run", () => {
  it("probes its peers and forwards to the one running the requested kind", async () => {
    // FAKE is first in placement order only because the probe demoted OLLAMA's
    // neighbour; without the probe the node would dial the list head instead.
    const dialed: string[] = [];
    const node = await nodeWithPeers({
      dialed,
      peerExecutors: async (baseUrl) =>
        baseUrl === FAKE ? ["fake", "cli-agent"] : ["ollama"],
    });

    await drain(node.handle(await signedEnvelope({ executor: "cli-agent" })));

    expect(dialed).toEqual([FAKE]);
  });

  it("asks each peer once, however many requests arrive", async () => {
    // A probe per forward would put a round trip in front of every request to
    // learn something that only changes when a peer restarts.
    const dialed: string[] = [];
    const probed: string[] = [];
    const node = await nodeWithPeers({
      dialed,
      peerExecutors: async (baseUrl) => {
        probed.push(baseUrl);
        return ["ollama"];
      },
    });

    for (const n of [1, 2, 3]) {
      await drain(
        node.handle(
          await signedEnvelope({
            executor: "ollama",
            messageId: `message_${n}`,
            requestId: `request_${n}`,
          }),
        ),
      );
    }

    expect(probed.sort()).toEqual([OLLAMA, FAKE]);
    expect(dialed).toHaveLength(3);
  });

  it("never has more than eight probes in flight", async () => {
    // With discovery on the peer list is as large as the mesh. A socket per
    // peer to answer one routing question is the exhaustion this project
    // refuses to build, so the fan-out is paced rather than unbounded.
    const identity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const peers = Array.from({ length: 40 }, (_, i) => ({
      baseUrl: `http://127.0.0.1:${9000 + i}`,
    }));
    let inFlight = 0;
    let peak = 0;
    const node = createInProcessNode({
      identity,
      executor: localExecutor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers,
      peerExecutors: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        return ["ollama"];
      },
      dial: async (): Promise<PeerConnection> => ({
        async *execute(envelope) {
          yield { requestId: envelope.requestId, sequence: 0, type: "completed" as const };
        },
        async close() {},
      }),
    });

    await drain(node.handle(await signedEnvelope({ executor: "ollama" })));

    expect(peak).toBeLessThanOrEqual(8);
    expect(peak).toBeGreaterThan(1);
  });

  it("still forwards to a peer it could not probe", async () => {
    // An unreachable peer is unknown, not incapable. Dropping it would make a
    // request that names an executor fail on a mesh that would have served it.
    const dialed: string[] = [];
    const node = await nodeWithPeers({
      dialed,
      peerExecutors: async () => {
        throw new Error("connection refused");
      },
    });

    await drain(node.handle(await signedEnvelope({ executor: "ollama" })));

    expect(dialed).toEqual([OLLAMA]);
  });

  it("says the kind is unavailable, not that the peer is untrusted", async () => {
    // A gateway with peers does not fall back to local execution, so this
    // request is refused. An operator reading "no owned peer for private work"
    // would go looking for a trust misconfiguration that is not there.
    const identity = await createIdentityFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 101),
    );
    const dialed: string[] = [];
    const node = createInProcessNode({
      identity,
      executor: localExecutor,
      replayMemory: createMemoryReplayMemory(),
      sessionStore: createMemorySessionStore(),
      clock: () => 1_000,
      peers: [{ baseUrl: OLLAMA }],
      peerExecutors: async () => ["ollama"],
      dial: async (baseUrl): Promise<PeerConnection> => {
        dialed.push(baseUrl);
        throw new Error("should not dial");
      },
    });

    const events: ExecutionEvent[] = [];
    for await (const event of node.handle(
      await signedEnvelope({ executor: "cli-agent" }),
    )) {
      events.push(event);
    }

    const failure = events.find((event) => event.type === "failed");
    expect(failure).toBeDefined();
    expect(failure && "error" in failure ? failure.error.message : "").toContain(
      "cli-agent",
    );
    expect(dialed).toEqual([]);
  });

  it("does not probe at all when the request names no executor", async () => {
    const dialed: string[] = [];
    let probes = 0;
    const node = await nodeWithPeers({
      dialed,
      peerExecutors: async () => {
        probes += 1;
        return ["ollama"];
      },
    });

    await drain(node.handle(await signedEnvelope({})));

    expect(dialed).toEqual([OLLAMA]);
    expect(probes).toBe(0);
  });
});
