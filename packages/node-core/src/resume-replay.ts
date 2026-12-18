import { defined } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/protocol";
import type { AdmittedEnvelope } from "./admission.js";
import { executorScopeDenial, unknownExecutorDenial } from "./executor-scope.js";
import type { NodeRuntime } from "./node-runtime.js";
import { DenialReason, denyRequest } from "./request-denial.js";

export function isResumeWithCache(
  runtime: NodeRuntime,
  resumeFromSequence: number | undefined,
  requestId: string,
  sender: string,
): boolean {
  if (resumeFromSequence === undefined) return false;
  return runtime.historyByRequestId.get(requestId)?.sender === sender;
}

/**
 * Cached history exists only where this node executed locally — a forwarding
 * node returns before recording any — so the scope that governed producing this
 * output has to govern re-serving it. Without this, anyone who learned a
 * requestId could replay a tool-executing executor's output past the gate that
 * denied them the executor itself.
 */
export async function* replayFromHistory(
  runtime: NodeRuntime,
  admitted: AdmittedEnvelope,
  resumeFromSequence: number,
): AsyncIterable<ExecutionEvent> {
  const kind = admitted.payload.executor ?? runtime.executors.defaultKind;
  const chosen = runtime.executors.byKind(kind);
  const denial =
    chosen === undefined
      ? unknownExecutorDenial(kind)
      : await executorScopeDenial(admitted, runtime.options, chosen);
  if (denial !== null) {
    yield* denyRequest(runtime.log, admitted.requestId as string, denial, {
      reason: DenialReason.ExecutorScope,
    });
    return;
  }
  const cached = defined(runtime.historyByRequestId.get(admitted.requestId as string));
  for (const event of cached.events) {
    if (event.sequence > resumeFromSequence) yield event;
  }
}
