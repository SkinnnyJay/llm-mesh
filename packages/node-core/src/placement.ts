import type { DataPolicy } from "@mesh/protocol";

export type TrustProfile = "owned" | "public";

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
    return options.peers.filter((peer) => (peer.trustProfile ?? "owned") === "owned");
  }
  return [...options.peers];
}
