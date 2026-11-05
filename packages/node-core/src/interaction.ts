/**
 * Turns one handled request into an {@link InteractionRecord} for the admin
 * console. The record is built from the events the node streams back plus a
 * trace the handler fills in as it decides things, so it carries ids, counts,
 * times and reason codes, and never a prompt, an output or a thought
 * (invariant 9).
 */
import type {
  InteractionPhases,
  InteractionPlacement,
  InteractionRecord,
  PlacementAttempt,
} from "@mesh/metrics";
import type { Envelope, ExecutionEvent } from "@mesh/protocol";

/** What the handler learned while handling one request. Mutated as it goes. */
export interface InteractionTrace {
  sender: string;
  senderVerified: boolean;
  sessionId?: string;
  refusal?: string;
  executor?: string;
  placement: InteractionPlacement;
  phases: InteractionPhases;
}

/** Ids from an envelope admission may not have checked, kept short and printable. */
const MAX_ID_CHARS = 200;
function safeId(value: unknown): string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS
    ? value
    : "(invalid)";
}

export function startTrace(envelope: Envelope): InteractionTrace {
  return {
    sender: safeId(envelope.sender),
    senderVerified: false,
    // Refused until a placement decision says otherwise, so every early
    // return is filed as a refusal without each having to say so.
    placement: { mode: "refused" },
    phases: {},
  };
}

export function recordAttempt(trace: InteractionTrace | undefined, attempt: PlacementAttempt): void {
  if (trace === undefined) return;
  (trace.placement.attempts ??= []).push(attempt);
  if (attempt.outcome === "served") trace.placement.peer = attempt.peer;
}

/**
 * Re-yields the handler's events untouched, and once the stream ends, for any
 * reason, hands the finished record to `onInteraction`. A throwing observer
 * is swallowed: metrics must never break a request.
 */
export async function* observeInteraction(
  envelope: Envelope,
  events: AsyncIterable<ExecutionEvent>,
  trace: InteractionTrace,
  clock: () => number,
  onInteraction: (record: InteractionRecord) => void,
): AsyncIterable<ExecutionEvent> {
  const receivedAtMs = clock();
  let firstTokenAtMs: number | undefined;
  let outputEvents = 0;
  let terminal: Extract<ExecutionEvent, { type: "completed" | "failed" }> | undefined;
  let usage: Extract<ExecutionEvent, { type: "usage" }> | undefined;

  try {
    for await (const event of events) {
      switch (event.type) {
        case "token":
          firstTokenAtMs ??= clock();
          outputEvents += 1;
          break;
        case "usage":
          usage = event;
          break;
        case "checkpoint":
          trace.phases.checkpointAtMs = clock();
          break;
        case "completed":
        case "failed":
          terminal = event;
          break;
        default:
          break;
      }
      yield event;
    }
  } finally {
    const failed = terminal === undefined || terminal.type === "failed";
    const record: InteractionRecord = {
      requestId: safeId(envelope.requestId),
      sender: trace.sender,
      senderVerified: trace.senderVerified,
      receivedAtMs,
      finishedAtMs: clock(),
      // A stream that ended without a terminal event was abandoned by the
      // caller or cut off; it did not complete.
      outcome: failed ? "failed" : "completed",
      outputEvents,
      placement: trace.placement,
      phases: trace.phases,
      ...(trace.sessionId === undefined ? {} : { sessionId: trace.sessionId }),
      ...(firstTokenAtMs === undefined ? {} : { firstTokenAtMs }),
      ...(failed
        ? { errorCode: terminal?.type === "failed" ? terminal.error.code : "ABANDONED" }
        : {}),
      ...(trace.refusal === undefined ? {} : { refusal: trace.refusal }),
      ...(trace.executor === undefined ? {} : { executor: trace.executor }),
      // A resumed request replays cached events; the original request already
      // counted that usage, so counting it here would bill it twice.
      ...(usage === undefined || trace.placement.mode === "resumed" ? {} : usageFields(usage, trace.placement.mode)),
    };
    try {
      onInteraction(record);
    } catch {
      // The observer's failure is its own; the request already finished.
    }
  }
}

function usageFields(
  usage: Extract<ExecutionEvent, { type: "usage" }>,
  mode: InteractionPlacement["mode"],
): Partial<InteractionRecord> {
  const { inputTokens, outputTokens, reasoningTokens, model, loadMs, promptMs, generateMs, costUsd } =
    usage;
  return {
    inputTokens,
    outputTokens,
    // A forwarded request's figures are the peer's account of work it ran.
    usageSource: mode === "forwarded" ? "peer" : "executor",
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(model === undefined ? {} : { model }),
    ...(loadMs === undefined ? {} : { loadMs }),
    ...(promptMs === undefined ? {} : { promptMs }),
    ...(generateMs === undefined ? {} : { generateMs }),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}
