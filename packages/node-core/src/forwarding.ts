import { randomUUID } from "node:crypto";
import { defined, MeshErrorCode, publicError } from "@mesh/domain";
import type { MeshLogger } from "@mesh/logging";
import { getMeshTracer } from "@mesh/observability";
import {
  DEFAULT_TRUST_PROFILE,
  type Envelope,
  type ExecutionEvent,
  type PeerConnection,
  PeerRefusedError,
  type SessionCheckpoint,
  transcriptContainsSecretLike,
} from "@mesh/protocol";
import { signCheckpointPushProof, verifyCheckpoint } from "./checkpoint.js";
import { failureEvent } from "./events.js";
import { denyNoOwnedPeer } from "./forward-denials.js";
import { PEER_UNAVAILABLE_EVENT } from "./log-events.js";
import { loggerFor } from "./logger.js";
import type { PeerRef } from "./placement.js";
import type { SessionCache } from "./session-cache.js";
import type { HandleOptions, InProcessNodeOptions } from "./types.js";

export interface ForwardContext {
  envelope: Envelope;
  handleOptions: HandleOptions;
  peers: readonly PeerRef[];
  node: InProcessNodeOptions;
  requestId: string;
  sessionId: string;
  /** This turn's signed policy digest, to spot a stricter earlier turn. */
  policyDigest: string;
  session: SessionCache;
  hadPublicLeftovers: boolean;
}

type PeerOutcome = "try-next" | "done";

interface PeerAttempt {
  peer: PeerRef;
  context: ForwardContext;
  log: MeshLogger;
}

function logSkip(attempt: PeerAttempt, reason: string): void {
  const { log, context, peer } = attempt;
  log.debug({
    event: "peer.skip",
    requestId: context.requestId,
    sessionId: context.sessionId,
    peer: peer.baseUrl,
    reason,
  });
}

/** Health check, checkpoint hand-over and dial. Null retires the peer for this turn. */
async function connectPeer(attempt: PeerAttempt): Promise<PeerConnection | null> {
  const { peer, context, log } = attempt;
  const { node, requestId, sessionId } = context;
  if (node.probe !== undefined) {
    const alive = await node.probe(peer.baseUrl).catch(() => false);
    if (!alive) {
      logSkip(attempt, "health probe failed");
      return null;
    }
  }

  if (!(await handOverCheckpoint(peer, context))) {
    logSkip(attempt, "checkpoint handover refused");
    return null;
  }

  try {
    return await defined(node.dial)(peer.baseUrl);
  } catch {
    log.warn({
      event: PEER_UNAVAILABLE_EVENT,
      requestId,
      sessionId,
      peer: peer.baseUrl,
      reason: "dial failed",
    });
    return null;
  }
}

interface StreamState {
  yieldedAny: boolean;
  lastSequence: number;
}

/**
 * A peer that refuses is not a peer that died: retire it and try the next
 * candidate. Only before the first event, though — once output has been
 * acknowledged downstream, another peer would duplicate it.
 */
function isRefusal(error: unknown, state: StreamState): error is PeerRefusedError {
  return !state.yieldedAny && error instanceof PeerRefusedError;
}

async function* streamFromPeer(
  attempt: PeerAttempt,
  connection: PeerConnection,
): AsyncGenerator<ExecutionEvent, PeerOutcome> {
  const { peer, context, log } = attempt;
  const { envelope, handleOptions, requestId, sessionId } = context;
  const forwardSpan = getMeshTracer("mesh-node").startSpan("mesh.peer.forward", {
    requestId,
    peer: peer.baseUrl,
  });

  const state: StreamState = { yieldedAny: false, lastSequence: -1 };
  try {
    for await (const event of connection.execute(envelope, handleOptions)) {
      state.yieldedAny = true;
      state.lastSequence = event.sequence;
      yield event;
    }
  } catch (error) {
    if (isRefusal(error, state)) {
      log.warn({
        event: "peer.skip",
        requestId,
        sessionId,
        peer: peer.baseUrl,
        reason: "peer refused the envelope",
        errorCode: error.error.code,
      });
      return "try-next";
    }
    forwardSpan.setError(MeshErrorCode.ExecutorUnavailable);
    log.warn({
      event: PEER_UNAVAILABLE_EVENT,
      requestId,
      sessionId,
      peer: peer.baseUrl,
      reason: "stream failed mid-flight",
    });
    yield peerUnavailableEvent(requestId, state.lastSequence);
    return "done";
  } finally {
    forwardSpan.end();
    await connection.close().catch(() => {});
  }
  context.session.preferredPeerBaseUrl = peer.baseUrl;
  await cachePeerCheckpoint(peer, context);
  return "done";
}

async function* forwardToPeer(attempt: PeerAttempt): AsyncGenerator<ExecutionEvent, PeerOutcome> {
  const connection = await connectPeer(attempt);
  if (connection === null) return "try-next";

  const { peer, context, log } = attempt;
  log.info({
    event: "peer.forward",
    requestId: context.requestId,
    sessionId: context.sessionId,
    peer: peer.baseUrl,
    trustProfile: peer.trustProfile ?? DEFAULT_TRUST_PROFILE,
  });
  return yield* streamFromPeer(attempt, connection);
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
  const { node, requestId, sessionId } = context;
  const log = loggerFor(node);

  for (const peer of context.peers) {
    const outcome = yield* forwardToPeer({ peer, context, log });
    if (outcome === "done") return;
  }

  if (context.hadPublicLeftovers) {
    yield* denyNoOwnedPeer(log, requestId, sessionId);
    return;
  }

  log.warn({
    event: PEER_UNAVAILABLE_EVENT,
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
export async function handOverCheckpoint(peer: PeerRef, context: ForwardContext): Promise<boolean> {
  const push = context.node.pushPeerCheckpoint;
  const cached = context.session.checkpoint;
  if (push === undefined || cached === undefined) return true;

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

export function requiresOwnedHandOver(context: ForwardContext, cached: SessionCheckpoint): boolean {
  if (context.session.ownedHandOverOnly) return true;
  // The marker above is in memory and is lost on restart or eviction. A
  // session's digest only ever tightens, so a checkpoint whose digest is not
  // this turn's carries an earlier, stricter turn this process may not have
  // seen: fail closed rather than trust the marker alone.
  if (cached.policyDigest !== context.policyDigest) return true;
  return transcriptContainsSecretLike(cached.recentMessages);
}

/** Keeps the worker's signed checkpoint so this node can pass it on. */
export async function cachePeerCheckpoint(peer: PeerRef, context: ForwardContext): Promise<void> {
  const fetchPeerCheckpoint = context.node.fetchPeerCheckpoint;
  if (fetchPeerCheckpoint === undefined) return;

  const checkpoint = await fetchPeerCheckpoint(
    peer.baseUrl,
    context.sessionId,
    peer.trustProfile ?? DEFAULT_TRUST_PROFILE,
  ).catch(() => null);
  if (checkpoint === null) return;
  if (!(await verifyCheckpoint(checkpoint))) return;
  // The signature proves who wrote it, never that it answers the session that
  // was asked for — verifyCheckpoint derives the issuer from the checkpoint's
  // own key, so a peer signing its own reply always passes. The receiving side
  // files a checkpoint under the sessionId it carries, so caching a mismatched
  // one puts the peer's transcript into an unrelated session at failover.
  if (checkpoint.sessionId !== context.sessionId) return;

  context.session.checkpoint = checkpoint;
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

export function peerUnavailableEvent(requestId: string, afterSequence = -1): ExecutionEvent {
  return failureEvent(
    requestId,
    publicError(MeshErrorCode.ExecutorUnavailable, "peer unavailable"),
    afterSequence + 1,
  );
}
