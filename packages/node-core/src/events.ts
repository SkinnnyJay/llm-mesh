import type { PublicMeshError } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/protocol";

export function failureEvent(
  requestId: string,
  error: PublicMeshError,
  sequence = 0,
): ExecutionEvent {
  return {
    requestId,
    sequence,
    type: "failed",
    error,
  };
}
