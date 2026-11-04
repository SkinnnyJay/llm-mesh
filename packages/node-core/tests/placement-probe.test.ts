/**
 * The other half of executor-aware placement: a node has to actually ask its
 * peers what they run, or the routing rule is a pure function nothing calls.
 * This exercises the forwarding path end to end — probe, prefer, forward.
 */
import { MeshErrorCode, asRequestId, asSessionId } from "@mesh/domain";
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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
  type PeerRef,
} from "../src/index.js";
import {
  FAILED_PEER_PROBE_TTL_MS,
  MAX_CACHED_PEER_PROBES,
  PEER_PROBE_TIMEOUT_MS,
  PEER_PROBE_TTL_MS,
} from "../src/in-process-node.js";

const OLLAMA = "http://127.0.0.1:8788";
const FAKE = "http://127.0.0.1:8789";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

async function signedEnvelope(options: {
  executor?: string;
  messageId?: string;
  requestId?: string;
  atMs?: number;
  private?: boolean;
}): Promise<Envelope> {
  const sender = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 1),
  );
  const policy =
    options.private === true
      ? { localOnly: false, sensitivity: "private" as const }
      : { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: options.messageId ?? "message_1",
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: options.atMs ?? 1_000,
    expiresAtMs: (options.atMs ?? 1_000) + 1_000,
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
  clock?: () => number;
  peers?: PeerRef[];
}): Promise<ReturnType<typeof createInProcessNode>> {
  const identity = await createIdentityFromSeed(
    Uint8Array.from({ length: 32 }, (_, index) => index + 101),
  );
  return createInProcessNode({
    identity,
    executor: localExecutor,
    replayMemory: createMemoryReplayMemory(),
    sessionStore: createMemorySessionStore(),
    clock: options.clock ?? (() => 1_000),
    peers: options.peers ?? [{ baseUrl: OLLAMA }, { baseUrl: FAKE }],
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
    // request is refused. EXECUTOR_UNAVAILABLE, not POLICY_DENY: nothing
    // refused the work on policy grounds, and a client stops retrying on a
    // policy denial.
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
    const error = failure && "error" in failure ? failure.error : undefined;
    expect(error?.code).toBe(MeshErrorCode.ExecutorUnavailable);
    expect(error?.message).toContain('"cli-agent"');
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

  it("gives up on a probe that never answers and still forwards", async () => {
    // A peer that accepts the connection and never replies would otherwise
    // hold up every request that names an executor, for good.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dialed: string[] = [];
    let asked!: () => void;
    const probing = new Promise<void>((resolve) => (asked = resolve));
    const node = await nodeWithPeers({
      dialed,
      peerExecutors: () => {
        asked();
        return new Promise(() => {});
      },
    });

    const done = drain(node.handle(await signedEnvelope({ executor: "ollama" })));
    await probing;
    await vi.advanceTimersByTimeAsync(PEER_PROBE_TIMEOUT_MS);
    await done;

    expect(dialed).toEqual([OLLAMA]);
  });

  it("treats a probe that throws synchronously as unknown", async () => {
    const dialed: string[] = [];
    const node = await nodeWithPeers({
      dialed,
      peerExecutors: () => {
        throw new Error("bad address");
      },
    });

    await drain(node.handle(await signedEnvelope({ executor: "ollama" })));

    expect(dialed).toEqual([OLLAMA]);
  });

  it("asks again once an answer is old, so a restarted peer is re-learned", async () => {
    let now = 1_000;
    const answers: Record<string, string[]> = { [OLLAMA]: ["ollama"], [FAKE]: ["fake"] };
    const dialed: string[] = [];
    const node = await nodeWithPeers({
      dialed,
      clock: () => now,
      peerExecutors: async (baseUrl) => answers[baseUrl],
    });
    const send = async (n: number): Promise<void> =>
      drain(
        node.handle(
          await signedEnvelope({
            executor: "cli-agent",
            messageId: `message_${n}`,
            requestId: `request_${n}`,
            atMs: now,
          }),
        ),
      );

    await send(1);
    expect(dialed).toEqual([]);

    answers[FAKE] = ["fake", "cli-agent"];
    now += PEER_PROBE_TTL_MS - 1;
    await send(2);
    expect(dialed).toEqual([]);

    now += 1;
    await send(3);
    expect(dialed).toEqual([FAKE]);
  });

  it("asks a peer it could not reach again sooner", async () => {
    let now = 1_000;
    let probes = 0;
    const node = await nodeWithPeers({
      dialed: [],
      clock: () => now,
      peers: [{ baseUrl: OLLAMA }],
      peerExecutors: async () => {
        probes += 1;
        throw new Error("connection refused");
      },
    });
    const send = async (n: number): Promise<void> =>
      drain(
        node.handle(
          await signedEnvelope({
            executor: "ollama",
            messageId: `message_${n}`,
            requestId: `request_${n}`,
            atMs: now,
          }),
        ),
      );

    await send(1);
    await send(2);
    expect(probes).toBe(1);

    now += FAILED_PEER_PROBE_TTL_MS;
    await send(3);
    expect(probes).toBe(2);
  });

  it("does not probe peers that private work could never be sent to", async () => {
    const probed: string[] = [];
    const node = await nodeWithPeers({
      dialed: [],
      peers: [
        { baseUrl: OLLAMA, trustProfile: "owned" },
        { baseUrl: FAKE, trustProfile: "public" },
      ],
      peerExecutors: async (baseUrl) => {
        probed.push(baseUrl);
        return ["ollama"];
      },
    });
    const envelope = await signedEnvelope({ executor: "ollama", private: true });

    await drain(node.handle(envelope));

    expect(probed).toEqual([OLLAMA]);
  });

  it("forgets the oldest peer rather than remembering every address it saw", async () => {
    // Discovery lets anyone announce an address, so an unbounded cache grows
    // for as long as the node runs.
    const peers = Array.from({ length: MAX_CACHED_PEER_PROBES + 1 }, (_, i) => ({
      baseUrl: `http://127.0.0.1:${10_000 + i}`,
    }));
    const probed: string[] = [];
    const node = await nodeWithPeers({
      dialed: [],
      peers,
      // Nobody runs the requested kind, so every request walks the whole list.
      peerExecutors: async (baseUrl) => {
        probed.push(baseUrl);
        return ["fake"];
      },
    });
    const send = async (n: number): Promise<void> =>
      drain(
        node.handle(
          await signedEnvelope({
            executor: "ollama",
            messageId: `message_${n}`,
            requestId: `request_${n}`,
          }),
        ),
      );

    await send(1);
    probed.length = 0;
    await send(2);

    // The newest peer pushed out the oldest, so the oldest is asked again.
    expect(probed[0]).toBe(peers[0]!.baseUrl);
  });

  it("stops asking once a peer runs the requested kind", async () => {
    // That peer is tried first whatever the rest answer, so waiting on them,
    // a dead one included, would only delay the forward.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const peers = [
      { baseUrl: OLLAMA },
      ...Array.from({ length: 20 }, (_, i) => ({ baseUrl: `http://127.0.0.1:${9100 + i}` })),
    ];
    const probed: string[] = [];
    const dialed: string[] = [];
    const node = await nodeWithPeers({
      dialed,
      peers,
      peerExecutors: (baseUrl) => {
        probed.push(baseUrl);
        // Every peer but the head hangs until the probe deadline.
        return baseUrl === OLLAMA ? Promise.resolve(["ollama"]) : new Promise(() => {});
      },
    });

    // No timers are advanced: if the node waited on the hanging probes, this
    // would never finish.
    await drain(node.handle(await signedEnvelope({ executor: "ollama" })));

    expect(dialed).toEqual([OLLAMA]);
    expect(probed.length).toBeLessThanOrEqual(8);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
