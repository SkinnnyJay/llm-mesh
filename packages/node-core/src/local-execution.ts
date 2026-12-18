import {
  MeshErrorCode,
  type PublicMeshError,
  publicError,
  type RequestId,
  type SessionId,
} from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/protocol";
import type { AdmittedEnvelope } from "./admission.js";
import { executeWithinBudget, nextSequence } from "./budgeted-execution.js";
import { failureEvent } from "./events.js";
import { executorScopeDenial, unknownExecutorDenial } from "./executor-scope.js";
import type { NodeRuntime } from "./node-runtime.js";
import type { RoutedRequest } from "./peer-routing.js";
import { DenialReason, denyRequest } from "./request-denial.js";
import { rememberHistory } from "./session-cache.js";
import { issueCheckpoint } from "./session-checkpoints.js";
import { persistSession, sessionOwnerRefusal, unownedSessionRefusal } from "./session-record.js";
import { DEFAULT_MAX_CACHED_REQUESTS, type NodeExecutor } from "./types.js";

function denySessionOwner(
  runtime: NodeRuntime,
  admitted: AdmittedEnvelope,
  denial: PublicMeshError,
) {
  return denyRequest(runtime.log, admitted.requestId as string, denial, {
    sessionId: admitted.sessionId as string,
    sender: admitted.sender,
    reason: DenialReason.SessionOwner,
  });
}

async function* runAndPersist(
  runtime: NodeRuntime,
  request: RoutedRequest,
  chosen: NodeExecutor,
): AsyncIterable<ExecutionEvent> {
  const { options } = runtime;
  const { admitted, handleOptions, session } = request;
  const current = await options.sessionStore.get(admitted.sessionId as SessionId);
  if (current !== null && current.ownerNodeId === undefined) {
    yield* denySessionOwner(runtime, admitted, unownedSessionRefusal());
    return;
  }
  if (current !== null && current.ownerNodeId !== admitted.sender) {
    yield* denySessionOwner(runtime, admitted, sessionOwnerRefusal());
    return;
  }
  const history = current?.recentMessages ?? [];

  const result = yield* executeWithinBudget(
    chosen.executor,
    {
      requestId: admitted.requestId as RequestId,
      prompt: admitted.payload.prompt,
      ...(history.length === 0 ? {} : { history }),
    },
    handleOptions,
  );
  if (result === null) return;
  const { events } = result;

  const persisted = await persistSession(admitted, current, result.assistantText, options);
  if (!persisted.ok) {
    // Continues the stream's numbering rather than restarting at 0. A client
    // tracks the highest sequence it has seen to resume from, so a terminal
    // event numbered below the tokens preceding it is one the client filters
    // out — it would be told nothing rather than told the turn failed.
    yield failureEvent(
      admitted.requestId,
      publicError(MeshErrorCode.Conflict, "session persistence failed"),
      nextSequence(events),
    );
    return;
  }

  // Cached only once the turn is durable. Filling this before the write
  // succeeded meant a resume replayed the token stream without the failure
  // that followed it, so the client was told the turn worked while no store
  // anywhere held it — the one inconsistency a resumable session must not
  // manufacture.
  rememberHistory(
    runtime.historyByRequestId,
    admitted.requestId,
    admitted.sender,
    events,
    options.maxCachedRequests ?? DEFAULT_MAX_CACHED_REQUESTS,
  );

  const lastEvent = events.at(-1);
  if (lastEvent?.type === "failed") return;

  yield await issueCheckpoint(
    admitted.requestId,
    (lastEvent?.sequence ?? 0) + 1,
    persisted.value,
    options,
    session,
  );
}

export async function* executeLocally(
  runtime: NodeRuntime,
  request: RoutedRequest,
): AsyncIterable<ExecutionEvent> {
  const { admitted } = request;
  const requestId = admitted.requestId as string;
  // Choose the executor this request reaches. A named kind this node does not
  // run is refused rather than swapped, so a caller can tell what ran their prompt.
  const requestedKind = admitted.payload.executor ?? runtime.executors.defaultKind;
  const chosen = runtime.executors.byKind(requestedKind);
  if (chosen === undefined) {
    yield* denyRequest(runtime.log, requestId, unknownExecutorDenial(requestedKind), {
      reason: DenialReason.ExecutorUnknown,
    });
    return;
  }

  // Check the executor scope only after routing has settled that this node runs
  // the work, so a gateway never judges a grant against an executor it does not
  // run. Credential validity is settled earlier, in admission.
  const scopeDenial = await executorScopeDenial(admitted, runtime.options, chosen);
  if (scopeDenial !== null) {
    yield* denyRequest(runtime.log, requestId, scopeDenial, {
      reason: DenialReason.ExecutorScope,
    });
    return;
  }

  yield* runAndPersist(runtime, request, chosen);
}
