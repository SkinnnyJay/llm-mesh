import { getMeshTracer } from "@mesh/observability";
import { type Envelope, type ExecutionEvent, grantIsExpiring } from "@mesh/protocol";
import { type AdmittedEnvelope, admitEnvelope } from "./admission.js";
import { executeLocally } from "./local-execution.js";
import { type NodeRuntime, now } from "./node-runtime.js";
import { routeToPeers } from "./peer-routing.js";
import { denyRequest } from "./request-denial.js";
import { isResumeWithCache, replayFromHistory } from "./resume-replay.js";
import { passSenderGates, refuseIfRateLimited } from "./sender-gates.js";
import { rememberConsumed, type SessionCache, touchSession } from "./session-cache.js";
import type { HandleOptions } from "./types.js";

function admit(runtime: NodeRuntime, envelope: Envelope, skipReplay: boolean) {
  const { options } = runtime;
  return admitEnvelope(envelope, {
    identity: options.identity,
    replayMemory: options.replayMemory,
    skipReplay,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.trustedGrantRoots === undefined
      ? {}
      : { trustedGrantRoots: options.trustedGrantRoots }),
    ...(options.deniedSenders === undefined ? {} : { deniedSenders: options.deniedSenders }),
  });
}

function recordAdmission(runtime: NodeRuntime, admitted: AdmittedEnvelope): void {
  runtime.log.info({
    event: "request.admitted",
    requestId: admitted.requestId,
    sessionId: admitted.sessionId,
    sender: admitted.sender,
    policyDigest: admitted.policyDigest,
  });

  getMeshTracer("mesh-node")
    .startSpan("mesh.request.admit", {
      requestId: admitted.requestId as string,
      sessionId: admitted.sessionId as string,
    })
    .end();
}

function warnExpiringGrant(
  runtime: NodeRuntime,
  admitted: AdmittedEnvelope,
  session: SessionCache,
): void {
  const grant = admitted.grant;
  if (grant === undefined || session.grantExpiryWarned === true) return;
  if (!grantIsExpiring(grant, now(runtime.options))) return;
  session.grantExpiryWarned = true;
  runtime.log.warn({
    event: "grant.expiring",
    sessionId: admitted.sessionId as string,
    sender: admitted.sender,
    remainingMs: grant.expiresAtMs - now(runtime.options),
  });
}

/**
 * Holds the sender's in-flight slot while the request runs. Released in
 * `finally`, so a thrown executor, an abandoned stream, or a peer that dies
 * mid-forward all give the slot back. A leak here would be a slow,
 * self-inflicted denial of service.
 */
async function* serve(
  runtime: NodeRuntime,
  envelope: Envelope,
  admitted: AdmittedEnvelope,
  handleOptions: HandleOptions,
  inFlight: number,
): AsyncIterable<ExecutionEvent> {
  const session = touchSession(
    runtime.sessions,
    admitted.sessionId as string,
    runtime.maxCachedSessions,
  );
  rememberConsumed(session, admitted, now(runtime.options));

  const senderId = admitted.sender;
  runtime.inFlightBySender.set(senderId, inFlight + 1);
  try {
    warnExpiringGrant(runtime, admitted, session);
    const request = { admitted, handleOptions, session };
    if (yield* routeToPeers(runtime, envelope, request)) return;
    session.preferredPeerBaseUrl = undefined;
    yield* executeLocally(runtime, request);
  } finally {
    const remaining = (runtime.inFlightBySender.get(senderId) ?? 1) - 1;
    if (remaining > 0) runtime.inFlightBySender.set(senderId, remaining);
    else runtime.inFlightBySender.delete(senderId);
  }
}

export async function* handleEnvelope(
  runtime: NodeRuntime,
  envelope: Envelope,
  handleOptions: HandleOptions,
): AsyncIterable<ExecutionEvent> {
  const resumeAfter = handleOptions.resumeFromSequence;
  const skipReplay = isResumeWithCache(
    runtime,
    resumeAfter,
    envelope.requestId as string,
    envelope.sender,
  );

  const admitted = await admit(runtime, envelope, skipReplay);
  if (!admitted.ok) {
    yield* denyRequest(runtime.log, envelope.requestId, admitted.error);
    return;
  }
  const { value } = admitted;
  recordAdmission(runtime, value);

  if (
    resumeAfter !== undefined &&
    isResumeWithCache(runtime, resumeAfter, value.requestId, value.sender)
  ) {
    const limited = refuseIfRateLimited(runtime, value);
    if (limited !== null) {
      yield* denyRequest(runtime.log, envelope.requestId, limited.denial, limited.context);
      return;
    }
    yield* replayFromHistory(runtime, value, resumeAfter);
    return;
  }

  const gate = await passSenderGates(runtime, value);
  if (!gate.ok) {
    yield* denyRequest(runtime.log, envelope.requestId, gate.denial, gate.context);
    return;
  }
  yield* serve(runtime, envelope, value, handleOptions, gate.inFlight);
}
