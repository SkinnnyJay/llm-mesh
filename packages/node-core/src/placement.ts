import type { DataPolicy } from "@mesh/protocol";

export type TrustProfile = "owned" | "public";

export interface PeerRef {
  baseUrl: string;
  trustProfile?: TrustProfile;
}

export type PlacementDecision =
  | { mode: "local" }
  | { mode: "deny" }
  | { mode: "forward"; baseUrl: string };

export function placeWork(options: {
  peers: readonly PeerRef[];
  policy: DataPolicy;
}): PlacementDecision {
  if (options.policy.localOnly) {
    return { mode: "local" };
  }

  const eligible =
    options.policy.sensitivity === "private"
      ? options.peers.filter((peer) => (peer.trustProfile ?? "owned") === "owned")
      : options.peers;

  const first = eligible[0];
  if (first !== undefined) {
    return { mode: "forward", baseUrl: first.baseUrl };
  }

  // Peers are configured but none may see this work. Running it locally would
  // silently ignore the operator's routing intent, so refuse instead.
  return options.peers.length > 0 ? { mode: "deny" } : { mode: "local" };
}
