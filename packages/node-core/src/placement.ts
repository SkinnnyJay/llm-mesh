import {
  DEFAULT_TRUST_PROFILE,
  type DataPolicy,
  type TrustProfile,
} from "@mesh/protocol";

/** Re-exported so node-core consumers need not reach past it for one type. */
export type { TrustProfile } from "@mesh/protocol";

export interface PeerRef {
  baseUrl: string;
  trustProfile?: TrustProfile;
  /**
   * Executor kinds this peer says it runs, from its capabilities. A claim, not
   * a fact (invariant 2) — placement uses it to prefer and to skip, never to
   * guarantee, and the peer still refuses what it cannot serve.
   *
   * Absent means unprobed, which is not the same as "runs nothing".
   */
  executors?: readonly string[];
}

/**
 * Returns all peers eligible to receive this work under the given policy.
 *
 * Callers pass the *effective* policy (see `effectiveDataPolicy`), not the
 * policy as it arrived on the wire: a prompt that looks secret escalates to
 * private sensitivity and must not reach a public peer.
 */
export function selectPeers(options: {
  peers: readonly PeerRef[];
  policy: DataPolicy;
  /** Executor kind the request asked for, if it named one (ADR 0019). */
  executor?: string | undefined;
}): PeerRef[] {
  const trusted =
    options.policy.sensitivity === "private"
      ? options.peers.filter(
          (peer) => (peer.trustProfile ?? DEFAULT_TRUST_PROFILE) === "owned",
        )
      : [...options.peers];

  if (options.executor === undefined) return trusted;

  const runsIt: PeerRef[] = [];
  const unprobed: PeerRef[] = [];
  for (const peer of trusted) {
    if (peer.executors === undefined) {
      unprobed.push(peer);
    } else if (peer.executors.includes(options.executor)) {
      runsIt.push(peer);
    }
  }
  return [...runsIt, ...unprobed];
}
