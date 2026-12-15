import {
  MeshErrorCode,
  publicError,
  type PublicMeshError,
  type RequestId,
  type SessionId,
} from "@mesh/domain";
import { getMeshTracer } from "@mesh/observability";
import {
  DEFAULT_TRUST_PROFILE,
  effectiveDataPolicy,
  grantIsExpiring,
  scopesAdmitExecutor,
  type ExecutionEvent,
  type Envelope,
} from "@mesh/protocol";
import { admitEnvelope, type AdmittedEnvelope } from "./admission.js";
import { createSenderRateLimiter, type SenderRateLimiter } from "./rate-limit.js";
import { resolveExecutors, type ResolvedExecutors } from "./executors.js";
import { failureEvent } from "./events.js";
import {
  denyNoOwnedPeer,
  denyNoPeerRunsExecutor,
  forwardToEligiblePeers,
} from "./forwarding.js";
import { loggerFor } from "./logger.js";
import { selectPeers, type PeerRef } from "./placement.js";
import {
  rememberConsumed,
  rememberHistory,
  touchSession,
  type CachedRequestHistory,
  type SessionCache,
} from "./session-cache.js";
import { issueCheckpoint, rehydrateCheckpoint } from "./session-checkpoints.js";
import { persistSession } from "./session-record.js";
import {
  DEFAULT_MAX_CACHED_REQUESTS,
  DEFAULT_MAX_CACHED_SESSIONS,
  DEFAULT_MAX_CONCURRENT_PER_SENDER,
  DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER,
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

  const executors = resolveExecutors(options);

  if (
    options.trustedGrantRoots !== undefined &&
    options.trustedGrantRoots.length > 0 &&
    options.executorKind === undefined &&
    options.executors === undefined
  ) {
    throw new TypeError(
      "mesh node: trustedGrantRoots configured without an executorKind",
    );
  }

  const historyByRequestId = new Map<string, CachedRequestHistory>();
  const sessions = new Map<string, SessionCache>();
  const inFlightBySender = new Map<string, number>();
  const rateLimiter = createSenderRateLimiter(
    options.maxRequestsPerMinutePerSender ?? DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER,
  );
  const maxCachedSessions = options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS;
  const knownExecutors = createPeerExecutorLookup(options);

  return {
    handle(envelope, handleOptions = {}) {
      return handleEnvelope(
        envelope,
        handleOptions,
        options,
        historyByRequestId,
        sessions,
        maxCachedSessions,
        inFlightBySender,
        rateLimiter,
        executors,
        knownExecutors,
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
    rehydrateCheckpoint(checkpoint, proof, grant) {
      return rehydrateCheckpoint(
        checkpoint,
        options,
        sessions,
        maxCachedSessions,
        proof,
        grant,
      );
    },
  };
}


async function executorScopeDenial(
  admitted: AdmittedEnvelope,
  options: InProcessNodeOptions,
  chosen: { kind: string; toolExecuting?: boolean },
): Promise<PublicMeshError | null> {
  const isLocalSender = admitted.sender === (await options.identity.getNodeId());
  if (isLocalSender) return null;

  const grantRoots = options.trustedGrantRoots ?? [];
  if (grantRoots.length > 0) {
    const scopes = admitted.grant?.scopes;
    const admits =
      scopes !== undefined &&
      scopesAdmitExecutor(scopes, chosen.kind, chosen.toolExecuting === true);
    return admits
      ? null
      : publicError(MeshErrorCode.PolicyDeny, "executor not within grant scope");
  }

  if (chosen.toolExecuting === true && options.allowCliAgentPublic !== true) {
    return publicError(
      MeshErrorCode.PolicyDeny,
      "tool-executing executor requires owned caller",
    );
  }
  return null;
}

const MAX_CONCURRENT_PEER_PROBES = 8;
/**
 * How long one probe may take before the peer counts as unknown. A peer that
 * accepts a connection and never answers would otherwise hold up every request
 * that names an executor.
 */
export const PEER_PROBE_TIMEOUT_MS = 1_000;
/** How long an answer is reused. A peer that restarts with new executors is re-learned after this. */
export const PEER_PROBE_TTL_MS = 5 * 60_000;
/** How long a failed or timed-out probe is reused, so a dead peer is not asked on every request. */
export const FAILED_PEER_PROBE_TTL_MS = 30_000;
/** Most peers remembered. Discovery lets anyone announce an address, so the cache is bounded. */
export const MAX_CACHED_PEER_PROBES = 1_024;

type PeerExecutorLookup = (
  peers: readonly PeerRef[],
  executor: string,
) => Promise<PeerRef[]>;

interface CachedProbe {
  expiresAtMs: number;
  executors: Promise<readonly string[] | undefined>;
}

function createPeerExecutorLookup(options: InProcessNodeOptions): PeerExecutorLookup {
  const ask = options.peerExecutors;
  if (ask === undefined) return async (peers) => [...peers];

  const now = (): number => options.clock?.() ?? Date.now();
  const cache = new Map<string, CachedProbe>();

  const start = (baseUrl: string): CachedProbe => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, PEER_PROBE_TIMEOUT_MS, undefined);
      timer.unref?.();
    });
    const entry: CachedProbe = { expiresAtMs: Number.POSITIVE_INFINITY, executors: deadline };
    entry.executors = Promise.race([Promise.resolve(baseUrl).then(ask), deadline])
      .catch(() => undefined)
      .then((executors) => {
        clearTimeout(timer);
        entry.expiresAtMs =
          now() + (executors === undefined ? FAILED_PEER_PROBE_TTL_MS : PEER_PROBE_TTL_MS);
        return executors;
      });
    return entry;
  };

  const probe = async (peer: PeerRef): Promise<PeerRef> => {
    if (peer.executors !== undefined) return peer;
    let entry = cache.get(peer.baseUrl);
    if (entry === undefined || entry.expiresAtMs <= now()) {
      cache.delete(peer.baseUrl);
      if (cache.size >= MAX_CACHED_PEER_PROBES) {
        cache.delete(cache.keys().next().value!);
      }
      entry = start(peer.baseUrl);
      cache.set(peer.baseUrl, entry);
    }
    const executors = await entry.executors;
    return executors === undefined ? peer : { ...peer, executors };
  };

  return (peers, executor) =>
    new Promise((resolve) => {
      const probed = [...peers];
      let next = 0;
      let found = false;
      const worker = async (): Promise<void> => {
        for (let i = next++; i < peers.length && !found; i = next++) {
          probed[i] = await probe(peers[i]!);
          if (probed[i]!.executors?.includes(executor) === true && !found) {
            found = true;
            resolve([...probed]);
          }
        }
      };
      const settle = (): void => resolve(probed);
      void Promise.all(
        Array.from({ length: Math.min(MAX_CONCURRENT_PEER_PROBES, peers.length) }, worker),
      ).then(settle, settle);
    });
}

function isResumeWithCache(
  resumeFromSequence: number | undefined,
  requestId: string,
  historyByRequestId: Map<string, CachedRequestHistory>,
  sender: string,
): boolean {
  if (resumeFromSequence === undefined) return false;
  return historyByRequestId.get(requestId)?.sender === sender;
}


async function* handleEnvelope(
  envelope: Envelope,
  handleOptions: HandleOptions,
  options: InProcessNodeOptions,
  historyByRequestId: Map<string, CachedRequestHistory>,
  sessions: Map<string, SessionCache>,
  maxCachedSessions: number,
  inFlightBySender: Map<string, number>,
  rateLimiter: SenderRateLimiter,
  executors: ResolvedExecutors,
  knownExecutors: PeerExecutorLookup,
): AsyncIterable<ExecutionEvent> {
  const skipReplay = isResumeWithCache(
    handleOptions.resumeFromSequence,
    envelope.requestId as string,
    historyByRequestId,
    envelope.sender,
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

  if (
    isResumeWithCache(
      handleOptions.resumeFromSequence,
      admitted.value.requestId,
      historyByRequestId,
      admitted.value.sender,
    )
  ) {
    // Cached history exists only where this node executed locally — a
    // forwarding node returns before recording any — so the scope that
    // governed producing this output has to govern re-serving it. Without
    // this, anyone who learned a requestId could replay a tool-executing
    // executor's output past the gate that denied them the executor itself.
    const resumeKind = admitted.value.payload.executor ?? executors.defaultKind;
    const resumeChosen = executors.byKind(resumeKind);
    const resumeDenial =
      resumeChosen === undefined
        ? publicError(MeshErrorCode.PolicyDeny, `node does not run executor "${resumeKind}"`)
        : await executorScopeDenial(admitted.value, options, resumeChosen);
    if (resumeDenial !== null) {
      log.warn({
        event: "request.denied",
        requestId: envelope.requestId,
        errorCode: resumeDenial.code,
        message: resumeDenial.message,
        reason: "scope.executor",
      });
      yield failureEvent(envelope.requestId, resumeDenial);
      return;
    }
    const cachedEvents = historyByRequestId.get(admitted.value.requestId)!.events;
    for (const event of cachedEvents) {
      if (event.sequence > handleOptions.resumeFromSequence!) {
        yield event;
      }
    }
    return;
  }

  // Claimed after admission, so an unauthenticated flood cannot consume a
  // sender's allowance, and released in `finally` below so a thrown executor,
  // an abandoned stream, or a peer that dies mid-forward all give the slot
  // back. A leak here would be a slow, self-inflicted denial of service.
  const senderId = admitted.value.sender;

  if (!rateLimiter.admit(senderId, options.clock?.() ?? Date.now())) {
    const denial = publicError(
      MeshErrorCode.ResourceExceeded,
      "sender is sending too fast",
    );
    log.warn({
      event: "request.denied",
      requestId: envelope.requestId,
      sessionId: admitted.value.sessionId as string,
      sender: senderId,
      errorCode: denial.code,
      message: denial.message,
      reason: "quota.rate",
    });
    yield failureEvent(envelope.requestId, denial);
    return;
  }

  const perSenderCap = options.maxConcurrentPerSender ?? DEFAULT_MAX_CONCURRENT_PER_SENDER;
  const inFlight = inFlightBySender.get(senderId) ?? 0;
  if (perSenderCap > 0 && inFlight >= perSenderCap) {
    const denial = publicError(
      MeshErrorCode.ResourceExceeded,
      "sender has too many requests in flight",
    );
    log.warn({
      event: "request.denied",
      requestId: envelope.requestId,
      sessionId: admitted.value.sessionId as string,
      sender: senderId,
      errorCode: denial.code,
      message: denial.message,
      reason: "quota.sender",
    });
    yield failureEvent(envelope.requestId, denial);
    return;
  }
  // The early check in admission only rejects replays that are already on
  // record. Copies arriving together all pass it, so this claim decides. It
  // comes after the quota gates, so a request refused for volume has not used
  // up its message id and the sender can retry the same envelope.
  const claimed = await options.replayMemory.remember(
    admitted.value.sender,
    admitted.value.messageId,
    admitted.value.expiresAtMs,
    options.clock?.() ?? Date.now(),
  );
  if (!claimed) {
    const denial = publicError(MeshErrorCode.Replay, "duplicate message id");
    log.warn({
      event: "request.denied",
      requestId: envelope.requestId,
      errorCode: denial.code,
      message: denial.message,
      sessionId: admitted.value.sessionId as string,
      sender: senderId,
      reason: "replay.concurrent",
    });
    yield failureEvent(envelope.requestId, denial);
    return;
  }
  const session = touchSession(
    sessions,
    admitted.value.sessionId as string,
    maxCachedSessions,
  );
  rememberConsumed(session, admitted.value, options.clock?.() ?? Date.now());

  inFlightBySender.set(senderId, inFlight + 1);
  try {

    const presentedGrant = admitted.value.grant;
    if (
      presentedGrant !== undefined &&
      session.grantExpiryWarned !== true &&
      grantIsExpiring(presentedGrant, options.clock?.() ?? Date.now())
    ) {
      session.grantExpiryWarned = true;
      log.warn({
        event: "grant.expiring",
        sessionId: admitted.value.sessionId as string,
        sender: admitted.value.sender,
        remainingMs:
          presentedGrant.expiresAtMs - (options.clock?.() ?? Date.now()),
      });
    }

    const peers = options.peers ?? [];
    const policy = admitted.value.payload.policy;
    const prompt = admitted.value.payload.prompt;
    const effectivePolicy = effectiveDataPolicy(policy, prompt);
    const sessionId = admitted.value.sessionId as string;
    if (effectivePolicy.sensitivity === "private") {
      session.ownedHandOverOnly = true;
    }

    if (!policy.localOnly) {
      const wanted = admitted.value.payload.executor;
      const trusted = selectPeers({ peers, policy: effectivePolicy });
      const eligible =
        wanted === undefined
          ? trusted
          : selectPeers({
              peers: await knownExecutors(trusted, wanted),
              policy: effectivePolicy,
              executor: wanted,
            });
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
        if (wanted !== undefined && trusted.length > 0) {
          yield* denyNoPeerRunsExecutor(log, admitted.value.requestId, sessionId, wanted);
        } else {
          yield* denyNoOwnedPeer(log, admitted.value.requestId, sessionId);
        }
        return;
      }
    }

    session.preferredPeerBaseUrl = undefined;

    // Only now is it settled that *this* node runs the work, which is the only
    // point at which "may this sender reach this executor" is a question about
    // the right executor. Checking before the routing decision made a gateway
    // judge a grant against an executor it never runs — denying work scoped to
    // the worker's executor, and admitting work scoped past its own.
    //
    // Credential validity is separate and already settled in admission: a
    // gateway will not relay for a principal its roots never vouched for.
    // Which executor this request reaches, decided before the gate that governs
  // it. A named kind this node does not run is refused rather than swapped for
  // one it does — a caller has to be able to tell what ran their prompt.
  const requestedKind = admitted.value.payload.executor ?? executors.defaultKind;
  const chosen = executors.byKind(requestedKind);
  if (chosen === undefined) {
    const denial = publicError(
      MeshErrorCode.PolicyDeny,
      `node does not run executor "${requestedKind}"`,
    );
    log.warn({
      event: "request.denied",
      requestId: envelope.requestId,
      errorCode: denial.code,
      message: denial.message,
      reason: "executor.unknown",
    });
    yield failureEvent(envelope.requestId, denial);
    return;
  }

  const scopeDenial = await executorScopeDenial(admitted.value, options, chosen);
    if (scopeDenial !== null) {
      log.warn({
        event: "request.denied",
        requestId: envelope.requestId,
        errorCode: scopeDenial.code,
        message: scopeDenial.message,
        reason: "scope.executor",
      });
      yield failureEvent(envelope.requestId, scopeDenial);
      return;
    }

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
    for await (const event of chosen.executor.execute({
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
      // Continues the stream's numbering rather than restarting at 0. A client
      // tracks the highest sequence it has seen to resume from, so a terminal
      // event numbered below the tokens preceding it is one the client filters
      // out — it would be told nothing rather than told the turn failed.
      yield failureEvent(
        admitted.value.requestId,
        publicError(MeshErrorCode.Conflict, "session persistence failed"),
        (events.at(-1)?.sequence ?? -1) + 1,
      );
      return;
    }

    // Cached only once the turn is durable. Filling this before the write
    // succeeded meant a resume replayed the token stream without the failure
    // that followed it, so the client was told the turn worked while no store
    // anywhere held it — the one inconsistency a resumable session must not
    // manufacture.
    rememberHistory(
      historyByRequestId,
      admitted.value.requestId,
      admitted.value.sender,
      events,
      options.maxCachedRequests ?? DEFAULT_MAX_CACHED_REQUESTS,
    );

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
  } finally {
    const remaining = (inFlightBySender.get(senderId) ?? 1) - 1;
    if (remaining > 0) inFlightBySender.set(senderId, remaining);
    else inFlightBySender.delete(senderId);
  }
}

