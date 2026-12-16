import { asSessionId, type SessionId } from "@mesh/domain";
import type { SessionRecord, SessionStore } from "@mesh/sessions";
import type { TurnOutcome } from "./chaos-harness.js";
import { defined } from "./defined.js";

export interface InvariantViolation {
  invariant: string;
  detail: string;
}

type Report = (invariant: string, detail: string) => void;

function checkUniqueSequences(turn: TurnOutcome, add: Report): void {
  const seen = new Set<number>();
  for (const event of turn.events) {
    if (seen.has(event.sequence)) {
      add("no duplicate sequence", `${turn.requestId} repeated sequence ${event.sequence}`);
      return;
    }
    seen.add(event.sequence);
  }
}

/**
 * `failed` is final and singular. `completed` is not terminal here — it means
 * the executor finished generating, and `checkpoint` is what says the turn is
 * durable — so completed-then-failed is a legitimate sequence and only a
 * failure that is followed by anything is a contradiction.
 */
function checkFailureIsFinal(turn: TurnOutcome, add: Report): void {
  const failures = turn.events.filter((event) => event.type === "failed");
  if (failures.length > 1) {
    add("one failure", `${turn.requestId} reported ${failures.length} failures`);
  }
  const first = turn.events.findIndex((event) => event.type === "failed");
  if (first !== -1 && first !== turn.events.length - 1) {
    add("failure is final", `${turn.requestId} emitted events after failing`);
  }
}

function checkSequenceAdvances(turn: TurnOutcome, add: Report): void {
  for (let i = 1; i < turn.events.length; i += 1) {
    const previous = defined(turn.events[i - 1]).sequence;
    const current = defined(turn.events[i]).sequence;
    if (current <= previous) {
      add("sequence advances", `${turn.requestId} went ${previous} -> ${current}`);
      return;
    }
  }
}

function load(store: SessionStore, sessionId: string): Promise<SessionRecord | null> {
  return store.get(asSessionId(sessionId) as SessionId);
}

async function checkDurable(
  turn: TurnOutcome,
  stores: readonly SessionStore[],
  add: Report,
): Promise<void> {
  for (const store of stores) {
    const record = await load(store, turn.sessionId);
    if (record?.recentMessages.some((m) => m.role === "user" && m.text === turn.prompt)) {
      return;
    }
  }
  add(
    "acknowledged work is durable",
    `${turn.requestId} completed but no store holds "${turn.prompt}"`,
  );
}

/** Runs `check` over every record each store holds for the sessions of this run. */
async function forEachRecord(
  stores: readonly SessionStore[],
  sessionIds: ReadonlySet<string>,
  check: (sessionId: string, record: SessionRecord) => void,
): Promise<void> {
  for (const store of stores) {
    for (const sessionId of sessionIds) {
      const record = await load(store, sessionId);
      if (record !== null) check(sessionId, record);
    }
  }
}

/**
 * The properties that must hold however the run went. These are the promises
 * the project actually makes — a scripted assertion can only check the path it
 * was written for, and the interesting failures are on the other paths.
 */
export async function checkInvariants(
  turns: readonly TurnOutcome[],
  stores: readonly SessionStore[],
): Promise<InvariantViolation[]> {
  const violations: InvariantViolation[] = [];
  const add: Report = (invariant, detail) => {
    violations.push({ invariant, detail });
  };

  for (const check of [checkUniqueSequences, checkFailureIsFinal, checkSequenceAdvances]) {
    for (const turn of turns) check(turn, add);
  }
  for (const turn of turns.filter((t) => t.acknowledged)) {
    await checkDurable(turn, stores, add);
  }

  const sessionIds = new Set(turns.map((t) => t.sessionId));
  await forEachRecord(stores, sessionIds, (sessionId, record) => {
    const userTurns = record.recentMessages.filter((m) => m.role === "user").map((m) => m.text);
    if (new Set(userTurns).size !== userTurns.length) {
      add("no duplicated turn", `${sessionId} holds a repeated user turn`);
    }
  });
  await forEachRecord(stores, sessionIds, (sessionId, record) => {
    if (record.version < 1) {
      add("version is positive", `${sessionId} stored version ${record.version}`);
    }
    if (record.recentMessages.length === 0 && record.version > 0) {
      add("stored turn has content", `${sessionId} at version ${record.version} is empty`);
    }
  });

  return violations;
}
