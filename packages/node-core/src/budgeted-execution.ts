import { MeshErrorCode, publicError } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/protocol";
import { failureEvent } from "./events.js";
import type { Executor, ExecutorRequest } from "./executor.js";
import type { HandleOptions } from "./types.js";
import { MAX_EXECUTION_EVENTS, MAX_EXECUTION_OUTPUT_BYTES } from "./types.js";

export interface ExecutionResult {
  events: ExecutionEvent[];
  assistantText: string;
}

/** The sequence a terminal event needs to follow everything already sent. */
export function nextSequence(events: readonly ExecutionEvent[]): number {
  return (events.at(-1)?.sequence ?? -1) + 1;
}

/**
 * Streams the executor's events within the event and byte budgets. Returns null
 * after reporting that a budget was exceeded.
 */
export async function* executeWithinBudget(
  executor: Executor,
  request: Omit<ExecutorRequest, "signal">,
  handleOptions: HandleOptions,
): AsyncGenerator<ExecutionEvent, ExecutionResult | null> {
  const events: ExecutionEvent[] = [];
  const assistantTokens: string[] = [];
  const outputController = new AbortController();
  const signal =
    handleOptions.signal === undefined
      ? outputController.signal
      : AbortSignal.any([handleOptions.signal, outputController.signal]);
  const overBudget = (message: string): ExecutionEvent => {
    outputController.abort();
    return failureEvent(
      request.requestId,
      publicError(MeshErrorCode.ResourceExceeded, message),
      nextSequence(events),
    );
  };
  let outputBytes = 0;
  for await (const event of executor.execute({ ...request, signal })) {
    if (events.length >= MAX_EXECUTION_EVENTS) {
      yield overBudget("executor response exceeded event budget");
      return null;
    }
    if (event.type === "token") {
      outputBytes += new TextEncoder().encode(event.text).byteLength;
      if (outputBytes > MAX_EXECUTION_OUTPUT_BYTES) {
        yield overBudget("executor response exceeded byte budget");
        return null;
      }
    }
    events.push(event);
    if (event.type === "token") assistantTokens.push(event.text);

    const resumeAfter = handleOptions.resumeFromSequence;
    if (resumeAfter === undefined || event.sequence > resumeAfter) yield event;
  }
  return { events, assistantText: assistantTokens.join("") };
}
