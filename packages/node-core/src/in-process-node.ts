/** The in-process node: admit an envelope, route or execute it, checkpoint it. */
import {
  MeshErrorCode,
  publicError,
  type RequestId,
  type SessionId,
} from "@mesh/domain";
import { getMeshTracer } from "@mesh/observability";
import {
  DEFAULT_TRUST_PROFILE,
  effectiveDataPolicy,
  scopesAdmitExecutor,
  type ExecutionEvent,
  type Envelope,
} from "@mesh/protocol";
import { admitEnvelope } from "./admission.js";
import { failureEvent } from "./events.js";
import { denyNoOwnedPeer, forwardToEligiblePeers } from "./forwarding.js";
import { loggerFor } from "./logger.js";
import { selectPeers } from "./placement.js";
import {
  rememberConsumed,
  rememberHistory,
  touchSession,
  type SessionCache,
} from "./session-cache.js";
import { issueCheckpoint, rehydrateCheckpoint } from "./session-checkpoints.js";
import { persistSession } from "./session-record.js";
import {
  DEFAULT_MAX_CACHED_REQUESTS,
  DEFAULT_MAX_CACHED_SESSIONS,
  MAX_EXECUTION_EVENTS,
  MAX_EXECUTION_OUTPUT_BYTES,
  type HandleOptions,
  type InProcessNode,
  type InProcessNodeOptions,
} from "./types.js";


export function createInProcessNode(
  options: InProcessNodeOptions,
): InProcessNode {
  if (
    options.peers !== undefined &&
    options.peers.length > 0 &&
    options.dial === undefined
  ) {
    throw new TypeError("mesh node: peers configured without a dial function");
  }

  // A scope naming executor kinds cannot be enforced by a node that will not
  // say which one it runs. Refusing at construction keeps the alternative —
  // silently admitting everything the grants were meant to bound — impossible.
  if (
    options.trustedGrantRoots !== undefined &&
    options.trustedGrantRoots.length > 0 &&
    options.executorKind === undefined
  ) {
    throw new TypeError(
      "mesh node: trustedGrantRoots configured without an executorKind",
    );
  }

  const historyByRequestId = new Map<string, readonly ExecutionEvent[]>();
  const sessions = new Map<string, SessionCache>();
  const maxCachedSessions = options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS;

  return {
    handle(envelope, handleOptions = {}) {
      return handleEnvelope(
        envelope,
        handleOptions,
        options,
        historyByRequestId,
        sessions,
        maxCachedSessions,
      );
    },
    exportCheckpoint(sessionId) {
      const session = sessions.get(sessionId);
      if (session === undefined) return null;
      // A transcript a public peer authored is not this node's to vouch for.
      // Serving it would let a client carry it to an owned fallback and install
      // it there, which is the hand-over rule this node just refused to break.
      if (session.publicOriginCheckpoint) return null;
      return session.checkpoint ?? null;
    },
    rehydrateCheckpoint(checkpoint) {
      return rehydrateCheckpoint(
        checkpoint,
        options,
        sessions,
        maxCachedSessions,
      );
    },
  };
}


function isResumeWithCache(
  resumeFromSequence: number | undefined,
  requestId: string,
  historyByRequestId: Map<string, readonly ExecutionEvent[]>,
): boolean {
  return resumeFromSequence !== undefined && historyByRequestId.has(requestId);
}


async function* handleEnvelope(
  envelope: Envelope,
  handleOptions: HandleOptions,
  options: InProcessNodeOptions,
  historyByRequestId: Map<string, readonly ExecutionEvent[]>,
  sessions: Map<string, SessionCache>,
  maxCachedSessions: number,
): AsyncIterable<ExecutionEvent> {
  const skipReplay = isResumeWithCache(
    handleOptions.resumeFromSequence,
    envelope.requestId as string,
    historyByRequestId,
  );

  const log = loggerFor(options);
  const admitted = await admitEnvelope(envelope, {
    identity: options.identity,
    replayMemory: options.replayMemory,
    skipReplay,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.trustedGrantRoots === undefined
      ? {}
      : { trustedGrantRoots: options.trustedGrantRoots }),
    ...(options.deniedSenders === undefined
      ? {}
      : { deniedSenders: options.deniedSenders }),
  });
  if (!admitted.ok) {
    log.warn({
      event: "request.denied",
      requestId: envelope.requestId,
      errorCode: admitted.error.code,
      message: admitted.error.message,
    });
    yield failureEvent(envelope.requestId, admitted.error);
    return;
  }

  log.info({
    event: "request.admitted",
    requestId: admitted.value.requestId,
    sessionId: admitted.value.sessionId,
    sender: admitted.value.sender,
    policyDigest: admitted.value.policyDigest,
  });

  const admitSpan = getMeshTracer("mesh-node").startSpan("mesh.request.admit", {
    requestId: admitted.value.requestId as string,
    sessionId: admitted.value.sessionId as string,
  });
  admitSpan.end();

  // Which executor this sender may reach. Checked after signature verification
  // so the sender is cryptographically confirmed, and here rather than in
  // admission because admission is shared by both transports and knows nothing
  // about what this node runs.
  //
  // With roots configured the answer comes from the grant's scopes; without
  // them it falls back to the original gate, so a node that has not opted in
  // behaves exactly as before. Local senders are exempt in both: `sender ===
  // localNodeId` is a same-key proof, stronger than any delegated credential.
  const grantRoots = options.trustedGrantRoots ?? [];
  const localNodeId = await options.identity.getNodeId();
  const isLocalSender = admitted.value.sender === localNodeId;

  if (grantRoots.length > 0 && !isLocalSender) {
    const scopes = admitted.value.grant?.scopes;
    const admits =
      scopes !== undefined &&
      scopesAdmitExecutor(
        scopes,
        options.executorKind!,
        options.toolExecutingExecutor === true,
      );
    if (!admits) {
      const denial = publicError(
        MeshErrorCode.PolicyDeny,
        "executor not within grant scope",
      );
      log.warn({
        event: "request.denied",
        requestId: envelope.requestId,
        errorCode: denial.code,
        message: denial.message,
        reason: "scope.executor",
      });
      yield failureEvent(envelope.requestId, denial);
      return;
    }
  } else if (options.toolExecutingExecutor && !options.allowCliAgentPublic) {
    if (!isLocalSender) {
      log.warn({
        event: "request.denied",
        requestId: envelope.requestId,
        errorCode: MeshErrorCode.PolicyDeny,
        message: "tool-executing executor requires owned caller",
      });
      yield failureEvent(
        envelope.requestId,
        publicError(MeshErrorCode.PolicyDeny, "tool-executing executor requires owned caller"),
      );
      return;
    }
  }

  if (isResumeWithCache(handleOptions.resumeFromSequence, admitted.value.requestId, historyByRequestId)) {
    const cachedEvents = historyByRequestId.get(admitted.value.requestId)!;
    for (const event of cachedEvents) {
      if (event.sequence > handleOptions.resumeFromSequence!) {
        yield event;
      }
    }
    return;
  }

  await options.replayMemory.remember(
    admitted.value.sender,
    admitted.value.messageId,
    admitted.value.expiresAtMs,
    options.clock?.() ?? Date.now(),
  );
  const session = touchSession(
    sessions,
    admitted.value.sessionId as string,
    maxCachedSessions,
  );
  rememberConsumed(session, admitted.value, options.clock?.() ?? Date.now());

  const peers = options.peers ?? [];
  const policy = admitted.value.payload.policy;
  const prompt = admitted.value.payload.prompt;
  const effectivePolicy = effectiveDataPolicy(policy, prompt);
  const sessionId = admitted.value.sessionId as string;
  if (effectivePolicy.sensitivity === "private") {
    session.ownedHandOverOnly = true;
  }

  if (!policy.localOnly) {
    const eligible = selectPeers({ peers, policy: effectivePolicy });
    if (eligible.length > 0) {
      const preferred = session.preferredPeerBaseUrl;
      if (preferred !== undefined) {
        const preferredIdx = eligible.findIndex((p) => p.baseUrl === preferred);
        if (preferredIdx > 0) {
          eligible.unshift(...eligible.splice(preferredIdx, 1));
        }
      }
      const hadPublicLeftovers =
        effectivePolicy.sensitivity === "private" &&
        peers.some((peer) => (peer.trustProfile ?? DEFAULT_TRUST_PROFILE) === "public");
      yield* forwardToEligiblePeers({
        envelope,
        handleOptions,
        peers: eligible,
        node: options,
        requestId: admitted.value.requestId,
        sessionId,
        session,
        hadPublicLeftovers,
      });
      return;
    }
    if (peers.length > 0) {
      yield* denyNoOwnedPeer(log, admitted.value.requestId, sessionId);
      return;
    }
  }

  session.preferredPeerBaseUrl = undefined;

  // Continuation is re-sent chat history, not migrated executor state: whatever
  // this node holds for the session — its own turns, or a rehydrated peer's
  // checkpoint — is what the model gets as context (ADR 0001 §5).
  const current = await options.sessionStore.get(
    admitted.value.sessionId as SessionId,
  );
  const history = current?.recentMessages ?? [];

  const events: ExecutionEvent[] = [];
  const assistantTokens: string[] = [];
  const outputController = new AbortController();
  const executionSignal =
    handleOptions.signal === undefined
      ? outputController.signal
      : AbortSignal.any([handleOptions.signal, outputController.signal]);
  let outputBytes = 0;
  for await (const event of options.executor.execute({
    requestId: admitted.value.requestId as RequestId,
    prompt: admitted.value.payload.prompt,
    ...(history.length === 0 ? {} : { history }),
    signal: executionSignal,
  })) {
    if (events.length >= MAX_EXECUTION_EVENTS) {
      outputController.abort();
      yield failureEvent(
        admitted.value.requestId,
        publicError(MeshErrorCode.ResourceExceeded, "executor response exceeded event budget"),
        (events.at(-1)?.sequence ?? -1) + 1,
      );
      return;
    }
    if (event.type === "token") {
      outputBytes += new TextEncoder().encode(event.text).byteLength;
      if (outputBytes > MAX_EXECUTION_OUTPUT_BYTES) {
        outputController.abort();
        yield failureEvent(
          admitted.value.requestId,
          publicError(MeshErrorCode.ResourceExceeded, "executor response exceeded byte budget"),
          (events.at(-1)?.sequence ?? -1) + 1,
        );
        return;
      }
    }
    events.push(event);
    if (event.type === "token") {
      assistantTokens.push(event.text);
    }

    if (
      handleOptions.resumeFromSequence === undefined ||
      event.sequence > handleOptions.resumeFromSequence
    ) {
      yield event;
    }
  }

  rememberHistory(
    historyByRequestId,
    admitted.value.requestId,
    events,
    options.maxCachedRequests ?? DEFAULT_MAX_CACHED_REQUESTS,
  );
  const persisted = await persistSession(
    admitted.value.sessionId as SessionId,
    current,
    admitted.value.payload.prompt,
    assistantTokens.join(""),
    admitted.value.policyDigest,
    policy.sensitivity === "private",
    options,
  );
  if (!persisted.ok) {
    yield failureEvent(
      admitted.value.requestId,
      publicError(MeshErrorCode.Conflict, "session persistence failed"),
    );
    return;
  }

  const lastEvent = events.at(-1);
  if (lastEvent?.type === "failed") {
    return;
  }

  yield await issueCheckpoint(
    admitted.value.requestId,
    (lastEvent?.sequence ?? 0) + 1,
    persisted.value,
    options,
    session,
  );
}

