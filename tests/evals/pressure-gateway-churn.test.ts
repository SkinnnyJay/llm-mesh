import { MeshErrorCode, publicError } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import { createInProcessNode, createMemoryReplayMemory, type Executor } from "@mesh/node-core";
import { type PeerConnection, PeerRefusedError } from "@mesh/protocol";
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
import { defined } from "../support/defined.js";

const GATEWAY_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

type PeerState = "healthy" | "refuses" | "dies-mid-stream" | "undialable";

function peerConnection(
  stateOf: () => PeerState,
  worker: ReturnType<typeof createInProcessNode>,
  label: string,
): PeerConnection {
  return {
    async *execute(envelope, options) {
      const state = stateOf();
      if (state === "refuses") {
        throw new PeerRefusedError(publicError(MeshErrorCode.SchemaInvalid, `${label} refused`));
      }
      let seen = 0;
      for await (const event of worker.handle(envelope, options ?? {})) {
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
          sessionStore: defined(workerStores.get(url)),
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
      return peerConnection(
        () => defined(state.get(baseUrl)),
        defined(workers.get(baseUrl)),
        baseUrl,
      );
    },
  });

  const client = await makeClient(0);
  const outcomes: TurnOutcome[] = [];
  for (let t = 0; t < turns; t += 1) {
    for (const url of state.keys()) {
      state.set(url, defined(STATES[Math.floor(random() * STATES.length)]));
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
    const { outcomes } = await churn(7, 10);
    expect(outcomes.some((turn) => turn.acknowledged)).toBe(true);
  }, 60_000);
});
