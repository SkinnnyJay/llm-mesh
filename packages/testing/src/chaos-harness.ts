import {
  asRequestId,
  asSessionId,
  ED25519_KEY_BYTES,
  MS_PER_MINUTE,
  type SessionId,
} from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type SignableEnvelope,
} from "@mesh/protocol";
import type { SessionStore } from "@mesh/sessions";

const MULBERRY32_INCREMENT = 0x6d2b79f5;
const UINT32_RANGE = 0x1_0000_0000;
const SEED_STRIDE = 7;
const SEED_BYTE_MODULUS = 251;

/** Deterministic RNG (mulberry32). A seed reproduces an entire run exactly. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + MULBERRY32_INCREMENT) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / UINT32_RANGE;
  };
}

export interface TurnOutcome {
  sessionId: string;
  requestId: string;
  messageId: string;
  prompt: string;
  events: ExecutionEvent[];
  /** True when the client saw a completed turn with no failure after it. */
  acknowledged: boolean;
  /** Token text the client actually received, in order. */
  tokens: string[];
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export async function signEnvelope(
  sender: IdentityProvider,
  options: {
    prompt: string;
    sessionId: string;
    messageId: string;
    requestId: string;
    now: number;
  },
): Promise<Envelope> {
  const policy = { localOnly: false };
  const unsigned: SignableEnvelope = {
    protocol: "mesh/1",
    messageId: options.messageId,
    sender: await sender.getNodeId(),
    senderPublicKey: hex(await sender.getPublicKey()),
    payloadType: "chat",
    issuedAtMs: options.now,
    expiresAtMs: options.now + MS_PER_MINUTE,
    nonce: `nonce_${options.messageId}`,
    sessionId: asSessionId(options.sessionId),
    requestId: asRequestId(options.requestId),
    policyDigest: await computePolicyDigest(policy),
    payload: { prompt: options.prompt, policy },
  };
  return { ...unsigned, signature: hex(await sender.sign(canonicalBytes(unsigned))) };
}

export function makeClient(index: number): Promise<IdentityProvider> {
  return createIdentityFromSeed(
    Uint8Array.from(
      { length: ED25519_KEY_BYTES },
      (_, i) => (i + index * SEED_STRIDE + 1) % SEED_BYTE_MODULUS,
    ),
  );
}

/** Collects a turn without letting one client's failure abort the run. */
export async function runTurn(
  handle: (envelope: Envelope) => AsyncIterable<ExecutionEvent>,
  envelope: Envelope,
  prompt: string,
): Promise<TurnOutcome> {
  const events: ExecutionEvent[] = [];
  try {
    for await (const event of handle(envelope)) events.push(event);
  } catch {}
  const failed = events.some((event) => event.type === "failed");
  return {
    sessionId: envelope.sessionId as string,
    requestId: envelope.requestId as string,
    messageId: envelope.messageId,
    prompt,
    events,
    acknowledged: !failed && events.some((event) => event.type === "completed"),
    tokens: events.flatMap((event) => (event.type === "token" ? [event.text] : [])),
  };
}

export interface InvariantViolation {
  invariant: string;
  detail: string;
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
  const add = (invariant: string, detail: string): void => {
    violations.push({ invariant, detail });
  };

  for (const turn of turns) {
    const seen = new Set<number>();
    for (const event of turn.events) {
      if (seen.has(event.sequence)) {
        add("no duplicate sequence", `${turn.requestId} repeated sequence ${event.sequence}`);
        break;
      }
      seen.add(event.sequence);
    }
  }

  // 2. `failed` is final and singular. `completed` is not terminal here — it
  //    means the executor finished generating, and `checkpoint` is what says
  //    the turn is durable — so completed-then-failed is a legitimate sequence
  //    and only a failure that is followed by anything is a contradiction.
  for (const turn of turns) {
    const failures = turn.events.filter((event) => event.type === "failed");
    if (failures.length > 1) {
      add("one failure", `${turn.requestId} reported ${failures.length} failures`);
    }
    const first = turn.events.findIndex((event) => event.type === "failed");
    if (first !== -1 && first !== turn.events.length - 1) {
      add("failure is final", `${turn.requestId} emitted events after failing`);
    }
  }

  for (const turn of turns) {
    for (let i = 1; i < turn.events.length; i += 1) {
      if (turn.events[i]!.sequence <= turn.events[i - 1]!.sequence) {
        add(
          "sequence advances",
          `${turn.requestId} went ${turn.events[i - 1]!.sequence} -> ${turn.events[i]!.sequence}`,
        );
        break;
      }
    }
  }

  for (const turn of turns.filter((t) => t.acknowledged)) {
    let found = false;
    for (const store of stores) {
      const record = await store.get(asSessionId(turn.sessionId) as SessionId);
      if (record?.recentMessages.some((m) => m.role === "user" && m.text === turn.prompt)) {
        found = true;
        break;
      }
    }
    if (!found) {
      add(
        "acknowledged work is durable",
        `${turn.requestId} completed but no store holds "${turn.prompt}"`,
      );
    }
  }

  for (const store of stores) {
    for (const sessionId of new Set(turns.map((t) => t.sessionId))) {
      const record = await store.get(asSessionId(sessionId) as SessionId);
      if (record === null) continue;
      const userTurns = record.recentMessages.filter((m) => m.role === "user").map((m) => m.text);
      if (new Set(userTurns).size !== userTurns.length) {
        add("no duplicated turn", `${sessionId} holds a repeated user turn`);
      }
    }
  }

  for (const store of stores) {
    for (const sessionId of new Set(turns.map((t) => t.sessionId))) {
      const record = await store.get(asSessionId(sessionId) as SessionId);
      if (record === null) continue;
      if (record.version < 1) {
        add("version is positive", `${sessionId} stored version ${record.version}`);
      }
      if (record.recentMessages.length === 0 && record.version > 0) {
        add("stored turn has content", `${sessionId} at version ${record.version} is empty`);
      }
    }
  }

  return violations;
}

/** A fault the harness can inject, chosen per turn. */
export type FaultKind =
  | "none"
  | "executor-throws"
  | "executor-stalls-then-throws"
  | "store-write-fails"
  | "consumer-hangs-up";

export const FAULT_KINDS: readonly FaultKind[] = [
  "none",
  "executor-throws",
  "executor-stalls-then-throws",
  "store-write-fails",
  "consumer-hangs-up",
];

export interface FaultPlan {
  kind: FaultKind;
  /** Which event index the fault lands on, when the fault has a position. */
  atEvent: number;
}

export function planFault(random: () => number, streamLength: number): FaultPlan {
  const kind = FAULT_KINDS[Math.floor(random() * FAULT_KINDS.length)]!;
  return { kind, atEvent: Math.floor(random() * streamLength) };
}

/**
 * Runs a turn, hanging up early when the plan says to. A consumer that stops
 * reading mid-stream is ordinary — a closed tab, a dropped connection — and it
 * is the path where a node's per-request bookkeeping is most likely to leak.
 */
export async function runTurnWithHangup(
  handle: (envelope: Envelope) => AsyncIterable<ExecutionEvent>,
  envelope: Envelope,
  prompt: string,
  hangUpAfter: number | null,
): Promise<TurnOutcome> {
  const events: ExecutionEvent[] = [];
  const iterator = handle(envelope)[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      events.push(next.value);
      if (hangUpAfter !== null && events.length > hangUpAfter) {
        await iterator.return?.(undefined);
        break;
      }
    }
  } catch {}
  const failed = events.some((event) => event.type === "failed");
  const hungUp = hangUpAfter !== null && events.length > hangUpAfter;
  return {
    sessionId: envelope.sessionId as string,
    requestId: envelope.requestId as string,
    messageId: envelope.messageId,
    prompt,
    events,
    acknowledged: !failed && !hungUp && events.some((event) => event.type === "completed"),
    tokens: events.flatMap((event) => (event.type === "token" ? [event.text] : [])),
  };
}
