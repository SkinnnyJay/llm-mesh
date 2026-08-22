/** Per-session and per-request memory this node keeps, and how it stays bounded. */
import type { ConsumedMessage, Envelope, ExecutionEvent, SessionCheckpoint } from "@mesh/protocol";
import { MAX_CONSUMED_MESSAGES_PER_SESSION } from "./types.js";

/**
 * Everything this node remembers about one session, in one entry so that the
 * four facts are evicted together.
 *
 * Holding them in separate FIFO-trimmed maps lets a session's checkpoint
 * outlive its `ownedHandOverOnly` marker, and a private transcript is then
 * eligible for hand-over to a public peer. One entry makes that
 * unrepresentable.
 */
export interface SessionCache {
  checkpoint?: SessionCheckpoint;
  consumed: ConsumedMessage[];
  preferredPeerBaseUrl?: string | undefined;
  /** Transcript was produced under private sensitivity — owned peers only. */
  ownedHandOverOnly: boolean;
  /**
   * Transcript was authored by a public peer, so it may not be installed on an
   * owned one. The mirror of `ownedHandOverOnly`: that keeps a private
   * transcript away from an untrusted peer, this keeps an untrusted peer's
   * transcript away from trusted hardware.
   */
  publicOriginCheckpoint: boolean;
  /**
   * Whether this session already warned that its grant is near expiry. Warning
   * once beats warning per request: a chatty client would otherwise drown the
   * signal it is meant to raise.
   */
  grantExpiryWarned?: boolean;
}

/** Gets or creates this session's entry, trimming the cache once. */
export function touchSession(
  sessions: Map<string, SessionCache>,
  sessionId: string,
  maxCachedSessions: number,
): SessionCache {
  let entry = sessions.get(sessionId);
  if (entry === undefined) {
    entry = { consumed: [], ownedHandOverOnly: false, publicOriginCheckpoint: false };
    sessions.set(sessionId, entry);
    trimFifoMap(sessions, maxCachedSessions);
  }
  return entry;
}

export function trimFifoMap<V>(map: Map<string, V>, maxSize: number): void {
  for (const oldest of map.keys()) {
    if (map.size <= maxSize) break;
    map.delete(oldest);
  }
}

/**
 * Keeps this request's events for a later resume and drops the oldest entries
 * once the bound is reached, so a long-lived node does not accumulate token
 * text in proportion to the traffic it has served.
 */
/**
 * Cached output, and whose it is. `requestId` is chosen by the sender, so it
 * cannot be the only key: a stranger who names someone else's request would
 * otherwise be handed their tokens, having proved only that it is *a* valid
 * sender, never that it is *the* one.
 */
export interface CachedRequestHistory {
  sender: string;
  events: readonly ExecutionEvent[];
}

export function rememberHistory(
  historyByRequestId: Map<string, CachedRequestHistory>,
  requestId: string,
  sender: string,
  events: readonly ExecutionEvent[],
  maxCachedRequests: number,
): void {
  historyByRequestId.set(requestId, { sender, events });
  for (const oldest of historyByRequestId.keys()) {
    if (historyByRequestId.size <= maxCachedRequests) break;
    historyByRequestId.delete(oldest);
  }
}

export function rememberConsumed(
  session: SessionCache,
  envelope: Envelope,
  now: number,
): void {
  const consumed = session.consumed.filter((entry) => entry.expiresAtMs >= now);
  consumed.push({
    sender: envelope.sender,
    messageId: envelope.messageId,
    expiresAtMs: envelope.expiresAtMs,
  });
  while (consumed.length > MAX_CONSUMED_MESSAGES_PER_SESSION) {
    consumed.shift();
  }
  session.consumed = consumed;
}
