import type { PublicMeshError } from "@mesh/domain";
import type { MeshLogger } from "@mesh/logging";
import type { ExecutionEvent } from "@mesh/protocol";
import { failureEvent } from "./events.js";
import { REQUEST_DENIED_EVENT } from "./log-events.js";

export const DenialReason = {
  ExecutorScope: "scope.executor",
  ExecutorUnknown: "executor.unknown",
  RateQuota: "quota.rate",
  SenderQuota: "quota.sender",
  ConcurrentReplay: "replay.concurrent",
  ReplayFull: "replay.full",
  SessionOwner: "session.owner",
  SessionLiveIds: "session.live",
} as const;

export interface DenialContext {
  sessionId?: string;
  sender?: string;
  reason?: (typeof DenialReason)[keyof typeof DenialReason];
}

/** Logs why a request was refused and yields the failure the client sees. */
export function* denyRequest(
  log: MeshLogger,
  requestId: string,
  denial: PublicMeshError,
  context: DenialContext = {},
): Generator<ExecutionEvent> {
  log.warn({
    event: REQUEST_DENIED_EVENT,
    requestId,
    errorCode: denial.code,
    message: denial.message,
    ...context,
  });
  yield failureEvent(requestId, denial);
}
