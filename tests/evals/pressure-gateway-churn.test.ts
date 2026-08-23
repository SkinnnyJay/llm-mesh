/**
 * A gateway routing to workers that keep dying, at points nobody chose.
 *
 * The failover gates kill a worker cleanly between turns. This kills it while
 * the gateway is mid-forward — the case where the gateway has already streamed
 * part of an answer to the client and then loses the machine producing it.
 * Continuing there would duplicate acknowledged output, which is the one thing
 * the north-star demo promises not to do.
 */
import { createIdentityFromSeed } from "@mesh/identity";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "@mesh/node-core";
import { MeshErrorCode, publicError } from "@mesh/domain";
import { PeerRefusedError, type PeerConnection } from "@mesh/protocol";
import { createMemorySessionStore } from "@mesh/sessions";
import {
  checkInvariants,
  makeClient,
  runTurn,
  seededRandom,
  signEnvelope,
  type TurnOutcome,
} from "@mesh/testing/chaos-harness";
import { describe, expect, it } from "vitest";

const GATEWAY_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

type PeerState = "healthy" | "refuses" | "dies-mid-stream" | "undialable";

/**
 * A connection to a real worker node, with the fault the run has chosen laid
 * over it. The worker is a genuine in-process node with its own store, because
 * a gateway does not persist work it forwards — the worker owns the session,
 * and a fake peer with no store would make the durability invariant untestable
 * rather than satisfied.
 */
function peerConnection(
  stateOf: () => PeerState,
  worker: ReturnType<typeof createInProcessNode>,
  label: string,
): PeerConnection {
  return {
    async *execute(envelope, options) {
      const state = stateOf();
      if (state === "refuses") {
        throw new PeerRefusedError(
          publicError(MeshErrorCode.SchemaInvalid, `${label} refused`),
        );
      }
      let seen = 0;
      for await (const event of worker.handle(envelope, options ?? {})) {
        // Dies after the first event: the client has been handed something,
        // and the gateway must not start again elsewhere.
        if (state === "dies-mid-stream" && seen === 1) {
          throw new Error(`${label} died mid-stream`);
        }
        seen += 1;
        yield event;
      }
    },
    async close() {},
  };
}

const localExecutor: Executor = {
  async *execute(request) {
    yield { requestId: request.requestId, sequence: 0, type: "accepted" };
    yield { requestId: request.requestId, sequence: 1, type: "token", text: request.prompt };
    yield { requestId: request.requestId, sequence: 2, type: "completed" };
  },
};

const STATES: readonly PeerState[] = [
  "healthy",
  "healthy",
  "refuses",
  "dies-mid-stream",
  "undialable",
];

async function churn(seed: number, turns: number) {
  const random = seededRandom(seed);
  const state = new Map<string, PeerState>([
    ["http://worker-a", "healthy"],
    ["http://worker-b", "healthy"],
  ]);
  const workerStores = new Map(
    [...state.keys()].map((url) => [url, createMemorySessionStore()] as const),
  );
  const workers = new Map(
    await Promise.all(
      [...state.keys()].map(async (url, index) => {
        const worker = createInProcessNode({
          identity: await createIdentityFromSeed(
            Uint8Array.from({ length: 32 }, (_, i) => (i + index * 31 + 60) % 251),
          ),
          executor: localExecutor,
          replayMemory: createMemoryReplayMemory(),
          sessionStore: workerStores.get(url)!,
          clock: () => 1_000_000,
          maxConcurrentPerSender: 0,
        });
        return [url, worker] as const;
      }),
    ),
  );

  const store = createMemorySessionStore();
  const node = createInProcessNode({
    identity: await createIdentityFromSeed(GATEWAY_SEED),
    executor: localExecutor,
    replayMemory: createMemoryReplayMemory(),
    sessionStore: store,
    clock: () => 1_000_000,
    maxConcurrentPerSender: 0,
    peers: [{ baseUrl: "http://worker-a" }, { baseUrl: "http://worker-b" }],
    dial: async (baseUrl) => {
      if (state.get(baseUrl) === "undialable") {
        throw new Error(`${baseUrl} unreachable`);
      }
      return peerConnection(() => state.get(baseUrl)!, workers.get(baseUrl)!, baseUrl);
    },
  });

  const client = await makeClient(0);
  const outcomes: TurnOutcome[] = [];
  for (let t = 0; t < turns; t += 1) {
    // Re-roll both workers before each turn: the mesh has to cope with the
    // shape it finds, not the shape it had last time.
    for (const url of state.keys()) {
      state.set(url, STATES[Math.floor(random() * STATES.length)]!);
    }
    const id = `t${t}`;
    const envelope = await signEnvelope(client, {
      prompt: `prompt-${id}`,
      sessionId: "session_churn",
      messageId: `msg_${id}`,
      requestId: `req_${id}`,
      now: 1_000_000,
    });
    outcomes.push(await runTurn((e) => node.handle(e), envelope, `prompt-${id}`));
  }
  return { outcomes, stores: [store, ...workerStores.values()], state };
}

describe("pressure — gateway churn", () => {
  it("holds its invariants however the workers behave", async () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const { outcomes, stores } = await churn(seed, 6);
      expect(await checkInvariants(outcomes, stores), `seed ${seed}`).toEqual([]);
    }
  }, 60_000);

  it("never streams a partial answer and then a second whole one", async () => {
    // A worker dying mid-stream must retire the request, not restart it
    // elsewhere: the client has already been handed those tokens.
    for (let seed = 100; seed <= 140; seed += 1) {
      const { outcomes } = await churn(seed, 6);
      for (const turn of outcomes) {
        const counts = new Map<string, number>();
        for (const text of turn.tokens) {
          counts.set(text, (counts.get(text) ?? 0) + 1);
        }
        for (const [text, count] of counts) {
          expect(count, `seed ${seed}: ${turn.requestId} sent "${text}" ${count} times`).toBe(1);
        }
      }
    }
  }, 60_000);

  it("serves the turn when at least one worker is healthy", async () => {
    // Degradation has a floor: a refusing or unreachable peer is routed
    // around, so a single healthy worker is enough.
    const { outcomes } = await churn(7, 10);
    expect(outcomes.some((turn) => turn.acknowledged)).toBe(true);
  }, 60_000);
});
