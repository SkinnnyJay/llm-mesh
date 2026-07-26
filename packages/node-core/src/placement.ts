export interface PeerRef {
  baseUrl: string;
}

export type PlacementDecision =
  | { mode: "local" }
  | { mode: "forward"; baseUrl: string };

export function placeWork(options: {
  peers: readonly PeerRef[];
}): PlacementDecision {
  const first = options.peers[0];
  if (first === undefined) {
    return { mode: "local" };
  }
  return { mode: "forward", baseUrl: first.baseUrl };
}
