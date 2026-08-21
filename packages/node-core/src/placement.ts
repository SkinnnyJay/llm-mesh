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
}): PeerRef[] {
  if (options.policy.sensitivity === "private") {
    return options.peers.filter(
      (peer) => (peer.trustProfile ?? DEFAULT_TRUST_PROFILE) === "owned",
    );
  }
  return [...options.peers];
}
