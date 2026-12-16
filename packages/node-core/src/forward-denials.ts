import { MeshErrorCode, publicError } from "@mesh/domain";
import type { MeshLogger } from "@mesh/logging";
import type { ExecutionEvent } from "@mesh/protocol";
import { failureEvent } from "./events.js";
import { REQUEST_DENIED_EVENT } from "./log-events.js";

/**
 * Private work exhausted every owned peer while public peers remain configured.
 * Emitted from two places — before forwarding, when filtering left nothing, and
 * after forwarding, when every eligible peer failed — so the code and message
 * live here rather than being written out twice.
 */
export function* denyNoOwnedPeer(
  log: MeshLogger,
  requestId: string,
  sessionId: string,
): Generator<ExecutionEvent> {
  const denial = publicError(MeshErrorCode.PolicyDeny, "no owned peer for private work");
  log.warn({
    event: REQUEST_DENIED_EVENT,
    requestId,
    sessionId,
    errorCode: denial.code,
    message: denial.message,
  });
  yield failureEvent(requestId, denial);
}

/**
 * Trusted peers exist, but none of them runs the executor the request named.
 * EXECUTOR_UNAVAILABLE rather than POLICY_DENY: nothing refused this work on
 * policy grounds, so a client may retry it on another node.
 */
export function* denyNoPeerRunsExecutor(
  log: MeshLogger,
  requestId: string,
  sessionId: string,
  executor: string,
): Generator<ExecutionEvent> {
  const denial = publicError(
    MeshErrorCode.ExecutorUnavailable,
    `no eligible peer runs executor "${executor}"`,
  );
  log.warn({
    event: REQUEST_DENIED_EVENT,
    requestId,
    sessionId,
    errorCode: denial.code,
    message: denial.message,
    reason: "executor.no-peer",
  });
  yield failureEvent(requestId, denial);
}
