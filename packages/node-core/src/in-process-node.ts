/** The in-process node: admit an envelope, route or execute it, checkpoint it. */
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
import { observeInteraction, startTrace, type InteractionTrace } from "./interaction.js";
import type { PlacementCandidate } from "@mesh/metrics";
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
  type NodeLimits,
} from "./types.js";

/** The limits a request is checked against, swappable while the node runs. */
interface LimitState extends NodeLimits {
  rateLimiter: SenderRateLimiter;
}

function checkedLimit(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
  return value;
}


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

  // Throws when the set is empty, names a kind twice, or has no default —
  // each of which is an operator finding out at startup rather than a user
  // finding out from a refusal.
  const executors = resolveExecutors(options);

  // A scope naming executor kinds cannot be enforced by a node that will not
  // say which one it runs. Refusing at construction keeps the alternative —
  // silently admitting everything the grants were meant to bound — impossible.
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
  /**
   * In-flight requests per sender. Entries are deleted at zero, so this is
   * bounded by concurrent senders rather than by senders ever seen.
   */
  const inFlightBySender = new Map<string, number>();
  const perMinute =
    options.maxRequestsPerMinutePerSender ?? DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER;
  const limits: LimitState = {
    maxConcurrentPerSender: options.maxConcurrentPerSender ?? DEFAULT_MAX_CONCURRENT_PER_SENDER,
    maxRequestsPerMinutePerSender: perMinute,
    deniedSenders: [...(options.deniedSenders ?? [])],
    rateLimiter: createSenderRateLimiter(perMinute),
  };
  const maxCachedSessions = options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS;
  const knownExecutors = createPeerExecutorLookup(options);

  return {
    limits() {
      const { rateLimiter: _rateLimiter, ...current } = limits;
      return { ...current, deniedSenders: [...current.deniedSenders] };
    },
    setLimits(next) {
      if (next.maxConcurrentPerSender !== undefined) {
        limits.maxConcurrentPerSender = checkedLimit(
          "maxConcurrentPerSender",
          next.maxConcurrentPerSender,
        );
      }
      if (
        next.maxRequestsPerMinutePerSender !== undefined &&
        next.maxRequestsPerMinutePerSender !== limits.maxRequestsPerMinutePerSender
      ) {
        limits.maxRequestsPerMinutePerSender = checkedLimit(
          "maxRequestsPerMinutePerSender",
          next.maxRequestsPerMinutePerSender,
        );
        // A fresh window: carrying old counts across a change of rate would
        // apply the new limit to traffic admitted under the old one.
        limits.rateLimiter = createSenderRateLimiter(limits.maxRequestsPerMinutePerSender);
      }
      if (next.deniedSenders !== undefined) limits.deniedSenders = [...next.deniedSenders];
      return this.limits();
    },
    stats() {
      let inFlight = 0;
      for (const count of inFlightBySender.values()) inFlight += count;
      return {
        cachedSessions: sessions.size,
        cachedRequests: historyByRequestId.size,
        inFlight,
        sendersInFlight: inFlightBySender.size,
      };
    },
    handle(envelope, handleOptions = {}) {
      const onInteraction = options.onInteraction;
      const trace = onInteraction === undefined ? undefined : startTrace(envelope);
      const events = handleEnvelope(
        envelope,
        handleOptions,
        options,
        historyByRequestId,
        sessions,
        maxCachedSessions,
        inFlightBySender,
        limits,
        executors,
        knownExecutors,
        trace,
      );
      return trace === undefined || onInteraction === undefined
        ? events
        : observeInteraction(
            envelope,
            events,
            trace,
            () => options.clock?.() ?? Date.now(),
            onInteraction,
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


/**
 * Why this sender may not reach the executor this node is about to run, or
 * null when it may.
 *
 * With roots configured the answer comes from the grant's scopes; without them
 * it falls back to the original tool-executing gate, so a node that has not
 * opted in behaves exactly as before. A local sender is exempt from both:
 * `sender === localNodeId` is a same-key proof, stronger than any delegated
 * credential this node would issue itself.
 */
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

/** How many peers a node asks about executors at once. See ADR 0020. */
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
  /** Infinity while the probe is in flight, so concurrent requests share it. */
  expiresAtMs: number;
  executors: Promise<readonly string[] | undefined>;
}

/**
 * Fills in what each peer says it runs, where the node has a way to ask.
 *
 * Concurrent requests share one in-flight probe. Answers are reused for
 * PEER_PROBE_TTL_MS, failures for FAILED_PEER_PROBE_TTL_MS. A probe that fails
 * or takes longer than PEER_PROBE_TIMEOUT_MS leaves the peer unknown, which
 * placement treats as "might serve it", so an unreachable peer is routed to as
 * it was before placement knew about executors.
 *
 * Probing stops at the first peer known to run the requested kind. Placement
 * puts that peer ahead of every unknown one, so asking the rest of the mesh
 * cannot change who is tried first, and peers left unasked stay unknown,
 * still eligible as failover behind it.
 */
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
    // `.then` rather than calling `ask` directly, so a hook that throws
    // synchronously becomes a failed probe instead of failing the request.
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
        // Map iteration is insertion order, so this drops the oldest probe.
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
      // Paced rather than a `Promise.all` over the whole list: with discovery
      // on, the peer list is as large as the mesh, and one socket per peer to
      // answer one routing question is the exhaustion the project refuses to
      // build.
      const probed = [...peers];
      let next = 0;
      let found = false;
      const worker = async (): Promise<void> => {
        for (let i = next++; i < peers.length && !found; i = next++) {
          probed[i] = await probe(peers[i]!);
          if (probed[i]!.executors?.includes(executor) === true && !found) {
            found = true;
            // A snapshot: probes still in flight finish into the cache, not
            // into a list placement is already ranking.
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

/**
 * Whether this caller may be served from cache. The sender is compared as well
 * as the request id, because the id is the sender's own choice — before
 * admission it is a claim, and admission proves it before anything is served.
 */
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
  limits: LimitState,
  executors: ResolvedExecutors,
  knownExecutors: PeerExecutorLookup,
  trace: InteractionTrace | undefined,
): AsyncIterable<ExecutionEvent> {
  const now = (): number => options.clock?.() ?? Date.now();
  /** Notes a refusal reason, and that nothing was placed. */
  const refuse = (reason: string): void => {
    if (trace === undefined) return;
    trace.refusal = reason;
    trace.placement.mode = "refused";
  };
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
    ...(limits.deniedSenders.length === 0 ? {} : { deniedSenders: limits.deniedSenders }),
  });
  if (!admitted.ok) {
    refuse("admission");
    log.warn({
      event: "request.denied",
      requestId: envelope.requestId,
      errorCode: admitted.error.code,
      message: admitted.error.message,
    });
    yield failureEvent(envelope.requestId, admitted.error);
    return;
  }

  if (trace !== undefined) {
    trace.sender = admitted.value.sender;
    trace.senderVerified = true;
    trace.sessionId = admitted.value.sessionId as string;
    trace.phases.admittedAtMs = now();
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
    if (trace !== undefined) {
      trace.placement.mode = "resumed";
      trace.executor = resumeKind;
    }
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
      refuse("scope.executor");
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

  // Volume before parallelism: a sender over its rate is refused whether or
  // not it has anything in flight, and the check is cheaper than the one below.
  if (!limits.rateLimiter.admit(senderId, now())) {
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
    refuse("quota.rate");
    yield failureEvent(envelope.requestId, denial);
    return;
  }

  const perSenderCap = limits.maxConcurrentPerSender;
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
    refuse("quota.sender");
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
    refuse("replay.concurrent");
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

    // Expiry is the only fleet-wide revocation there is, so a grant running out
    // has to be visible while there is still time to reissue. Warning after the
    // fact would just narrate an outage.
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
      // Trust first, so private work never spends a probe on a peer it could
      // not be sent to. Probing only matters when the request names an
      // executor: otherwise the answer cannot change the routing.
      const trusted = selectPeers({ peers, policy: effectivePolicy });
      const eligible =
        wanted === undefined
          ? trusted
          : selectPeers({
              peers: await knownExecutors(trusted, wanted),
              policy: effectivePolicy,
              executor: wanted,
            });
      if (trace !== undefined) {
        trace.placement.candidates = explainPlacement(peers, trusted, eligible, wanted);
      }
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
        if (trace !== undefined) {
          trace.placement.mode = "forwarded";
          trace.phases.placedAtMs = now();
        }
        yield* forwardToEligiblePeers({
          trace,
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
        // Trusted peers exist but none runs the kind: that is a capacity
        // problem, and the client may try elsewhere. A trust miss is a policy
        // decision it must not shop around.
        if (wanted !== undefined && trusted.length > 0) {
          refuse("placement.no-peer-runs-executor");
          yield* denyNoPeerRunsExecutor(log, admitted.value.requestId, sessionId, wanted);
        } else {
          refuse("placement.no-owned-peer");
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
    refuse("executor.unknown");
    yield failureEvent(envelope.requestId, denial);
    return;
  }
  if (trace !== undefined) {
    trace.executor = requestedKind;
    trace.placement.mode = "local";
    trace.phases.placedAtMs = now();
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
      refuse("scope.executor");
      yield failureEvent(envelope.requestId, scopeDenial);
      return;
    }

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
    if (trace !== undefined) trace.phases.executorStartAtMs = now();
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
    // Release however this request ended — completed, denied, threw, or the
    // consumer stopped reading. Deleting at zero keeps the map bounded by
    // concurrent senders rather than by senders ever seen.
    const remaining = (inFlightBySender.get(senderId) ?? 1) - 1;
    if (remaining > 0) inFlightBySender.set(senderId, remaining);
    else inFlightBySender.delete(senderId);
  }
}

/**
 * Why each configured peer was or was not a place this request could go, in
 * the order placement ranked them. The admin console's "placement explain"
 * view shows this; it names peers and rules, never the prompt.
 */
function explainPlacement(
  peers: readonly PeerRef[],
  trusted: readonly PeerRef[],
  eligible: readonly PeerRef[],
  wanted: string | undefined,
): PlacementCandidate[] {
  const eligibleUrls = new Set(eligible.map((peer) => peer.baseUrl));
  const trustedUrls = new Set(trusted.map((peer) => peer.baseUrl));
  const ranked = [
    ...eligible.map((peer): PlacementCandidate => ({ peer: peer.baseUrl, decision: "eligible" })),
  ];
  for (const peer of peers) {
    if (eligibleUrls.has(peer.baseUrl)) continue;
    ranked.push({
      peer: peer.baseUrl,
      decision: "excluded",
      reason: trustedUrls.has(peer.baseUrl)
        ? `does not run executor "${wanted ?? ""}"`
        : `trust: private work needs an owned peer, this one is ${peer.trustProfile ?? DEFAULT_TRUST_PROFILE}`,
    });
  }
  return ranked;
}
