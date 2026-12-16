import { asRequestId, asSessionId, ED25519_KEY_BYTES, MS_PER_MINUTE } from "@mesh/domain";
import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import {
  canonicalBytes,
  computePolicyDigest,
  type Envelope,
  type ExecutionEvent,
  type SignableEnvelope,
} from "@mesh/protocol";
import { defined } from "./defined.js";

export { checkInvariants, type InvariantViolation } from "./chaos-invariants.js";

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
  const kind = defined(FAULT_KINDS[Math.floor(random() * FAULT_KINDS.length)]);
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
