/** Choosing a peer, handing it the session, and what to do when none will take it. */
import { randomUUID } from "node:crypto";
import { MeshErrorCode, publicError } from "@mesh/domain";
import type { MeshLogger } from "@mesh/logging";
import { getMeshTracer } from "@mesh/observability";
import {
  DEFAULT_TRUST_PROFILE,
  PeerRefusedError,
  transcriptContainsSecretLike,
  type PeerConnection,
  type Envelope,
  type ExecutionEvent,
  type SessionCheckpoint,
} from "@mesh/protocol";
import { signCheckpointPushProof, verifyCheckpoint } from "./checkpoint.js";
import { failureEvent } from "./events.js";
import { recordAttempt, type InteractionTrace } from "./interaction.js";
import { loggerFor } from "./logger.js";
import type { PeerRef } from "./placement.js";
import type { SessionCache } from "./session-cache.js";
import type { HandleOptions, InProcessNodeOptions } from "./types.js";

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
  const denial = publicError(
    MeshErrorCode.PolicyDeny,
    "no owned peer for private work",
  );
  log.warn({
    event: "request.denied",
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
    event: "request.denied",
    requestId,
    sessionId,
    errorCode: denial.code,
    message: denial.message,
    reason: "executor.no-peer",
  });
  yield failureEvent(requestId, denial);
}

export interface ForwardContext {
  envelope: Envelope;
  handleOptions: HandleOptions;
  peers: readonly PeerRef[];
  node: InProcessNodeOptions;
  requestId: string;
  sessionId: string;
  session: SessionCache;
  hadPublicLeftovers: boolean;
  /** Filled with each peer tried, for the admin console's placement view. */
  trace?: InteractionTrace | undefined;
}

/**
 * Tries each eligible peer in order. On dial failure, moves to the next; so
 * does a `PeerRefusedError` raised before the first event, because a peer that
 * answers "no" has not consumed the request and the next candidate can still
 * serve it. Once any event has been yielded, failure yields
 * EXECUTOR_UNAVAILABLE without falling over to a further peer (documented) —
 * moving on there would duplicate acknowledged output.
 * If every peer fails to dial, yields EXECUTOR_UNAVAILABLE, or POLICY_DENY when
 * private work exhausted only owned peers but public peers remain configured.
 * On clean stream completion, records the successful peer as preferred for
 * the session so subsequent requests are routed there first, and caches that
 * peer's checkpoint so the next peer can continue the same transcript.
 */
export async function* forwardToEligiblePeers(
  context: ForwardContext,
): AsyncIterable<ExecutionEvent> {
  const { envelope, handleOptions, node, requestId, sessionId } = context;
  const log = loggerFor(node);

  for (const peer of context.peers) {
    if (node.probe !== undefined) {
      const alive = await node.probe(peer.baseUrl).catch(() => false);
      if (!alive) {
        recordAttempt(context.trace, {
          peer: peer.baseUrl,
          outcome: "skipped",
          reason: "health probe failed",
        });
        log.debug({
          event: "peer.skip",
          requestId,
          sessionId,
          peer: peer.baseUrl,
          reason: "health probe failed",
        });
        continue;
      }
    }

    if (!(await handOverCheckpoint(peer, context))) {
      recordAttempt(context.trace, {
        peer: peer.baseUrl,
        outcome: "skipped",
        reason: "checkpoint handover refused",
      });
      log.debug({
        event: "peer.skip",
        requestId,
        sessionId,
        peer: peer.baseUrl,
        reason: "checkpoint handover refused",
      });
      continue;
    }

    let connection: PeerConnection;
    try {
      connection = await node.dial!(peer.baseUrl);
    } catch {
      recordAttempt(context.trace, { peer: peer.baseUrl, outcome: "dial-failed" });
      log.warn({
        event: "peer.unavailable",
        requestId,
        sessionId,
        peer: peer.baseUrl,
        reason: "dial failed",
      });
      continue;
    }

    log.info({
      event: "peer.forward",
      requestId,
      sessionId,
      peer: peer.baseUrl,
      trustProfile: peer.trustProfile ?? DEFAULT_TRUST_PROFILE,
    });

    const forwardSpan = getMeshTracer("mesh-node").startSpan("mesh.peer.forward", {
      requestId,
      peer: peer.baseUrl,
    });

    let streamSucceeded = false;
    let yieldedAny = false;
    let refusedBeforeStreaming = false;
    let lastSequence = -1;
    try {
      for await (const event of connection.execute(envelope, handleOptions)) {
        yieldedAny = true;
        lastSequence = event.sequence;
        yield event;
      }
      streamSucceeded = true;
    } catch (error) {
      // A peer that refuses is not a peer that died: retire it and try the
      // next candidate. Only before the first event, though — once output has
      // been acknowledged downstream, another peer would duplicate it.
      if (!yieldedAny && error instanceof PeerRefusedError) {
        refusedBeforeStreaming = true;
        recordAttempt(context.trace, {
          peer: peer.baseUrl,
          outcome: "refused",
          reason: error.error.code,
        });
        log.warn({
          event: "peer.skip",
          requestId,
          sessionId,
          peer: peer.baseUrl,
          reason: "peer refused the envelope",
          errorCode: error.error.code,
        });
      } else {
        forwardSpan.setError(MeshErrorCode.ExecutorUnavailable);
        recordAttempt(context.trace, {
          peer: peer.baseUrl,
          outcome: "failed",
          reason: "stream failed mid-flight",
        });
        log.warn({
          event: "peer.unavailable",
          requestId,
          sessionId,
          peer: peer.baseUrl,
          reason: "stream failed mid-flight",
        });
        yield peerUnavailableEvent(requestId, lastSequence);
      }
    } finally {
      forwardSpan.end();
      await connection.close().catch(() => {});
    }
    if (refusedBeforeStreaming) continue;
    if (streamSucceeded) {
      recordAttempt(context.trace, { peer: peer.baseUrl, outcome: "served" });
      context.session.preferredPeerBaseUrl = peer.baseUrl;
      await cachePeerCheckpoint(peer, context);
    }
    return;
  }

  if (context.hadPublicLeftovers) {
    yield* denyNoOwnedPeer(log, requestId, sessionId);
    return;
  }

  log.warn({
    event: "peer.unavailable",
    requestId,
    sessionId,
    reason: "every eligible peer was exhausted",
  });
  yield peerUnavailableEvent(requestId);
}

/**
 * Gives the peer the transcript the previous worker produced, so failing over
 * continues the session instead of starting an empty one. Returns false when
 * the peer refused or is unreachable, which retires it for this turn.
 *
 * Public peers never receive a transcript that was produced under private
 * effective sensitivity or that contains secret-like user turns — even when
 * this turn's signed policy would admit them for the new prompt alone.
 */
export async function handOverCheckpoint(
  peer: PeerRef,
  context: ForwardContext,
): Promise<boolean> {
  const push = context.node.pushPeerCheckpoint;
  const cached = context.session.checkpoint;
  if (push === undefined || cached === undefined) return true;

  // The peer that issued the cached checkpoint already holds it.
  if (context.session.preferredPeerBaseUrl === peer.baseUrl) {
    return true;
  }

  if (
    requiresOwnedHandOver(context, cached) &&
    (peer.trustProfile ?? DEFAULT_TRUST_PROFILE) === "public"
  ) {
    return true;
  }

  // The mirror: a transcript a public peer authored must not become the
  // history an owned node continues from. verifyCheckpoint cannot catch this —
  // it derives the issuer from the checkpoint's own key, so a peer signing its
  // own reply always passes.
  if (
    context.session.publicOriginCheckpoint &&
    (peer.trustProfile ?? DEFAULT_TRUST_PROFILE) === "owned"
  ) {
    return true;
  }

  try {
    // Signed here rather than by the issuer: this node is the one delivering,
    // and a gateway hands on a checkpoint a third node wrote (ADR 0017).
    const proof = await signCheckpointPushProof(context.node.identity, cached, {
      nonce: `push_${randomUUID()}`,
      ...(context.node.clock === undefined ? {} : { now: context.node.clock() }),
    });
    const pushed = await push(peer.baseUrl, cached, proof, context.node.grant);
    if (pushed.ok) {
      loggerFor(context.node).info({
        event: "checkpoint.handover",
        sessionId: context.sessionId,
        peer: peer.baseUrl,
        version: cached.version,
        issuerNodeId: cached.issuerNodeId,
      });
    }
    return pushed.ok;
  } catch {
    return false;
  }
}

export function requiresOwnedHandOver(
  context: ForwardContext,
  cached: SessionCheckpoint,
): boolean {
  if (context.session.ownedHandOverOnly) return true;
  return transcriptContainsSecretLike(cached.recentMessages);
}

/** Keeps the worker's signed checkpoint so this node can pass it on. */
export async function cachePeerCheckpoint(
  peer: PeerRef,
  context: ForwardContext,
): Promise<void> {
  const fetchPeerCheckpoint = context.node.fetchPeerCheckpoint;
  if (fetchPeerCheckpoint === undefined) return;

  const checkpoint = await fetchPeerCheckpoint(peer.baseUrl, context.sessionId).catch(
    () => null,
  );
  if (checkpoint === null) return;
  if (!(await verifyCheckpoint(checkpoint))) return;
  // The signature proves who wrote it, never that it answers the session that
  // was asked for — verifyCheckpoint derives the issuer from the checkpoint's
  // own key, so a peer signing its own reply always passes. The receiving side
  // files a checkpoint under the sessionId it carries, so caching a mismatched
  // one puts the peer's transcript into an unrelated session at failover.
  if (checkpoint.sessionId !== context.sessionId) return;

  context.session.checkpoint = checkpoint;
  // Who signed it is not who may be trusted to write this session's history.
  // Recorded here rather than checked here: a public peer's transcript is
  // still the right thing to continue on another public peer.
  context.session.publicOriginCheckpoint =
    (peer.trustProfile ?? DEFAULT_TRUST_PROFILE) === "public";
  if (transcriptContainsSecretLike(checkpoint.recentMessages)) {
    context.session.ownedHandOverOnly = true;
  }
  loggerFor(context.node).info({
    event: "checkpoint.cached",
    sessionId: context.sessionId,
    peer: peer.baseUrl,
    version: checkpoint.version,
    issuerNodeId: checkpoint.issuerNodeId,
  });
}

export function peerUnavailableEvent(
  requestId: string,
  afterSequence = -1,
): ExecutionEvent {
  return failureEvent(
    requestId,
    publicError(MeshErrorCode.ExecutorUnavailable, "peer unavailable"),
    afterSequence + 1,
  );
}
