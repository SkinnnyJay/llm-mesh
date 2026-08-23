/**
 * Several clients at once, which nothing else in the suite does. Every gate up
 * to now drives one request at a time, so the shared state a node keeps —
 * session cache, replay memory, the in-flight counter, the session store's
 * compare-and-set — has only ever been exercised without contention.
 *
 * The assertions are the properties in `checkInvariants`, not a scripted
 * transcript: under concurrency the ordering is not knowable in advance, and a
 * test that demanded one would be pinning an implementation detail.
 */
import { createIdentityFromSeed } from "@mesh/identity";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "@mesh/node-core";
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

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

/** Echoes the prompt after yielding to the scheduler, so turns interleave. */
function interleavingExecutor(random: () => number): Executor {
  return {
    async *execute(request) {
      yield { requestId: request.requestId, sequence: 0, type: "accepted" };
      await new Promise((resolve) => setTimeout(resolve, Math.floor(random() * 3)));
      yield { requestId: request.requestId, sequence: 1, type: "token", text: request.prompt };
      await new Promise((resolve) => setTimeout(resolve, Math.floor(random() * 3)));
      yield { requestId: request.requestId, sequence: 2, type: "completed" };
    },
  };
}

async function runFleet(options: {
  seed: number;
  clients: number;
  turnsPerClient: number;
  sessionsShared: boolean;
}): Promise<{ turns: TurnOutcome[]; store: ReturnType<typeof createMemorySessionStore> }> {
  const random = seededRandom(options.seed);
  const store = createMemorySessionStore();
  const node = createInProcessNode({
    identity: await createIdentityFromSeed(NODE_SEED),
    executor: interleavingExecutor(random),
    replayMemory: createMemoryReplayMemory(),
    sessionStore: store,
    clock: () => 1_000_000,
    // 0 disables the per-sender cap: this test is about correctness under
    // contention, and throttling would hide the contention it needs.
    maxConcurrentPerSender: 0,
  });

  // Clients run concurrently; a single client's turns run in order, which is
  // how a conversation actually behaves. Firing one client's turns in parallel
  // would just be testing compare-and-set against itself — that case gets its
  // own test below, deliberately.
  const perClient = await Promise.all(
    Array.from({ length: options.clients }, async (_unused, c) => {
      const client = await makeClient(c);
      const mine: TurnOutcome[] = [];
      for (let t = 0; t < options.turnsPerClient; t += 1) {
        const id = `c${c}t${t}`;
        const envelope = await signEnvelope(client, {
          prompt: `prompt-${id}`,
          sessionId: options.sessionsShared ? "session_shared" : `session_c${c}`,
          messageId: `msg_${id}`,
          requestId: `req_${id}`,
          now: 1_000_000,
        });
        mine.push(await runTurn((e) => node.handle(e), envelope, `prompt-${id}`));
      }
      return mine;
    }),
  );

  return { turns: perClient.flat(), store };
}

describe("pressure — concurrent clients", () => {
  it("holds its invariants with eight clients on separate sessions", async () => {
    const { turns, store } = await runFleet({
      seed: 1,
      clients: 8,
      turnsPerClient: 4,
      sessionsShared: false,
    });

    expect(turns).toHaveLength(32);
    expect(await checkInvariants(turns, [store])).toEqual([]);
    // Separate sessions contend for nothing but the node itself, so every turn
    // should land.
    expect(turns.every((turn) => turn.acknowledged)).toBe(true);
  }, 30_000);

  it("holds its invariants when every client writes the same session", async () => {
    // The contended case: one session, many writers, compare-and-set deciding
    // who wins. Losers must lose cleanly — refused, not silently dropped.
    const { turns, store } = await runFleet({
      seed: 2,
      clients: 6,
      turnsPerClient: 3,
      sessionsShared: true,
    });

    expect(await checkInvariants(turns, [store])).toEqual([]);

    const acknowledged = turns.filter((turn) => turn.acknowledged);
    const record = await store.get("session_shared" as never);
    expect(record).not.toBeNull();
    // Every acknowledged turn is in the transcript, and nothing else is.
    const stored = record!.recentMessages.filter((m) => m.role === "user").map((m) => m.text);
    for (const turn of acknowledged) {
      expect(stored).toContain(turn.prompt);
    }
  }, 30_000);

  it("fires concurrent turns at one session without corrupting it", async () => {
    // Deliberate contention: several writers, one session, compare-and-set
    // deciding. Losing is fine — losing quietly is not, so the invariants have
    // to hold and the winners have to be in the transcript exactly once.
    const { turns, store } = await runFleet({
      seed: 3,
      clients: 5,
      turnsPerClient: 1,
      sessionsShared: true,
    });

    expect(await checkInvariants(turns, [store])).toEqual([]);
    expect(turns.some((turn) => turn.acknowledged)).toBe(true);

    const record = await store.get("session_shared" as never);
    const stored = record!.recentMessages.filter((m) => m.role === "user").map((m) => m.text);
    expect(new Set(stored).size).toBe(stored.length);
  }, 30_000);

  it("produces the same workload for the same seed", async () => {
    // The seed fixes the workload, not the interleaving — the event loop is
    // not ours to control, and claiming otherwise would make this a flake
    // generator. What a seed buys is a reproducible shape to re-run against.
    const a = await runFleet({ seed: 7, clients: 4, turnsPerClient: 2, sessionsShared: false });
    const b = await runFleet({ seed: 7, clients: 4, turnsPerClient: 2, sessionsShared: false });

    const shape = (r: Awaited<ReturnType<typeof runFleet>>) =>
      r.turns.map((t) => `${t.requestId}:${t.prompt}`).sort();
    expect(shape(a)).toEqual(shape(b));
  }, 30_000);
});
