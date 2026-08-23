/**
 * Faults arriving *during* a request, at a position nobody chose.
 *
 * The scripted chaos coverage kills a node between turns, which is the easy
 * window: nothing is in flight and the node has already written what it owes.
 * The window that matters is the one inside a request — after admission, after
 * tokens have been acknowledged to the client, before the turn is durable —
 * and the only honest way to test it is to land the fault at a random point
 * many times and check the promises still hold.
 */
import { MeshErrorCode } from "@mesh/domain";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  createInProcessNode,
  createMemoryReplayMemory,
  type Executor,
} from "@mesh/node-core";
import { createMemorySessionStore, type SessionStore } from "@mesh/sessions";
import {
  checkInvariants,
  makeClient,
  planFault,
  runTurnWithHangup,
  seededRandom,
  signEnvelope,
  type FaultPlan,
  type TurnOutcome,
} from "@mesh/testing/chaos-harness";
import { describe, expect, it } from "vitest";

const NODE_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const STREAM_EVENTS = 3;

/** Executes, or fails partway, according to the plan for this turn. */
function faultyExecutor(planFor: () => FaultPlan): Executor {
  return {
    async *execute(request) {
      const plan = planFor();
      const stream = [
        { requestId: request.requestId, sequence: 0, type: "accepted" as const },
        {
          requestId: request.requestId,
          sequence: 1,
          type: "token" as const,
          text: request.prompt,
        },
        { requestId: request.requestId, sequence: 2, type: "completed" as const },
      ];
      for (const [index, event] of stream.entries()) {
        if (
          (plan.kind === "executor-throws" ||
            plan.kind === "executor-stalls-then-throws") &&
          index === plan.atEvent
        ) {
          if (plan.kind === "executor-stalls-then-throws") {
            await new Promise((resolve) => setTimeout(resolve, 2));
          }
          throw new Error("injected executor fault");
        }
        yield event;
      }
    },
  };
}

/** A store that refuses a write when the turn's plan says to. */
function faultyStore(planFor: () => FaultPlan): SessionStore {
  const inner = createMemorySessionStore();
  return {
    get: (sessionId) => inner.get(sessionId),
    put: async (record, expectedVersion) =>
      planFor().kind === "store-write-fails"
        ? { ok: false as const, error: { code: MeshErrorCode.Conflict, message: "injected" } }
        : inner.put(record, expectedVersion),
  };
}

async function runWithFaults(seed: number, turns: number) {
  const random = seededRandom(seed);
  let current: FaultPlan = { kind: "none", atEvent: 0 };
  const planFor = (): FaultPlan => current;

  const store = faultyStore(planFor);
  const node = createInProcessNode({
    identity: await createIdentityFromSeed(NODE_SEED),
    executor: faultyExecutor(planFor),
    replayMemory: createMemoryReplayMemory(),
    sessionStore: store,
    clock: () => 1_000_000,
    maxConcurrentPerSender: 0,
  });

  const client = await makeClient(0);
  const outcomes: TurnOutcome[] = [];
  const plans: FaultPlan[] = [];
  for (let t = 0; t < turns; t += 1) {
    current = planFault(random, STREAM_EVENTS);
    plans.push(current);
    const id = `t${t}`;
    const envelope = await signEnvelope(client, {
      prompt: `prompt-${id}`,
      sessionId: "session_faults",
      messageId: `msg_${id}`,
      requestId: `req_${id}`,
      now: 1_000_000,
    });
    outcomes.push(
      await runTurnWithHangup(
        (e) => node.handle(e),
        envelope,
        `prompt-${id}`,
        current.kind === "consumer-hangs-up" ? current.atEvent : null,
      ),
    );
  }
  // The last turn's plan is still current; clear it so a caller can ask the
  // node for ordinary work afterwards.
  const clearFaults = (): void => {
    current = { kind: "none", atEvent: 0 };
  };
  return { outcomes, plans, store, node, clearFaults };
}

describe("pressure — faults inside the request", () => {
  it("holds its invariants across many seeds", async () => {
    // Forty seeds rather than one: a single seed exercises one arrangement of
    // faults, and the point is the arrangements nobody thought of. Four hundred
    // were swept while writing this and found nothing further, so forty is the
    // committed cost.
    for (let seed = 1; seed <= 40; seed += 1) {
      const { outcomes, plans, store } = await runWithFaults(seed, 6);
      const violations = await checkInvariants(outcomes, [store]);
      expect(
        violations,
        `seed ${seed} — faults ${plans.map((p) => p.kind).join(", ")}`,
      ).toEqual([]);
    }
  }, 60_000);

  it("never reports a turn durable that the store refused", async () => {
    // The specific lie worth ruling out: the client told the turn completed,
    // while nothing anywhere holds it.
    for (let seed = 50; seed <= 60; seed += 1) {
      const { outcomes, store } = await runWithFaults(seed, 5);
      for (const turn of outcomes.filter((o) => o.acknowledged)) {
        const record = await store.get("session_faults" as never);
        expect(
          record?.recentMessages.some((m) => m.text === turn.prompt),
          `seed ${seed}: ${turn.requestId} acknowledged but absent from the store`,
        ).toBe(true);
      }
    }
  }, 60_000);

  it("keeps serving after a fault, rather than wedging", async () => {
    // A leaked slot or a poisoned cache would show up as a node that works
    // until the first fault and refuses everything afterwards.
    const { node, clearFaults } = await runWithFaults(99, 8);
    clearFaults();
    const client = await makeClient(1);
    const envelope = await signEnvelope(client, {
      prompt: "after-the-storm",
      sessionId: "session_after",
      messageId: "msg_after",
      requestId: "req_after",
      now: 1_000_000,
    });

    const events: { type: string }[] = [];
    for await (const event of node.handle(envelope)) events.push(event);

    expect(events.some((event) => event.type === "failed")).toBe(false);
    expect(events.some((event) => event.type === "completed")).toBe(true);
  }, 60_000);
});
