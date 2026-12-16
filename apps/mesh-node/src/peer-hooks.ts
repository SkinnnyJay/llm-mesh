import type { createInProcessNode } from "@mesh/node-core";
import {
  type createHttpPeerTransport,
  fetchCapabilities,
  fetchCheckpointHttp,
  rehydrateCheckpointHttp,
} from "@mesh/transport-http";
import { isLibp2pAddress, toMultiaddr } from "./addresses.js";
import { healthProbe } from "./discovery.js";
import type { createGossipedExecutors } from "./gossiped-executors.js";
import type { Libp2pBundle } from "./libp2p-bundle.js";

export interface PeerLinks {
  http: ReturnType<typeof createHttpPeerTransport>;
  libp2p: Libp2pBundle | null;
  gossiped: ReturnType<typeof createGossipedExecutors> | null;
  checkpointToken: string | undefined;
}

type NodeOptions = Parameters<typeof createInProcessNode>[0];

export type PeerHooks = Required<
  Pick<
    NodeOptions,
    "dial" | "probe" | "peerExecutors" | "fetchPeerCheckpoint" | "pushPeerCheckpoint"
  >
>;

function requireLibp2p(bundle: Libp2pBundle | null, peerUrl: string): Libp2pBundle {
  if (bundle === null) {
    throw new Error(`cannot dial ${peerUrl} without --transport libp2p|both`);
  }
  return bundle;
}

/** How the node reaches a peer, choosing the transport from the shape of its address. */
export function createPeerHooks(links: PeerLinks): PeerHooks {
  const { http, libp2p, gossiped, checkpointToken } = links;
  const auth = checkpointToken === undefined ? undefined : { token: checkpointToken };
  return {
    dial: (peerUrl) => {
      if (!isLibp2pAddress(peerUrl)) return http.dial(peerUrl);
      return requireLibp2p(libp2p, peerUrl).transport.dial(toMultiaddr(peerUrl));
    },
    probe: healthProbe,
    peerExecutors: async (peerUrl) => {
      if (!isLibp2pAddress(peerUrl)) return (await fetchCapabilities(peerUrl)).executors;
      return (
        gossiped?.lookup(peerUrl) ??
        (await requireLibp2p(libp2p, peerUrl).fetchCapabilities(toMultiaddr(peerUrl))).executors
      );
    },
    fetchPeerCheckpoint: (peerUrl, sessionId) =>
      isLibp2pAddress(peerUrl)
        ? requireLibp2p(libp2p, peerUrl).fetchCheckpoint(toMultiaddr(peerUrl), sessionId, auth)
        : fetchCheckpointHttp(peerUrl, sessionId, auth),
    pushPeerCheckpoint: (peerUrl, checkpoint, proof) =>
      isLibp2pAddress(peerUrl)
        ? requireLibp2p(libp2p, peerUrl).rehydrateCheckpoint(
            toMultiaddr(peerUrl),
            checkpoint,
            proof,
          )
        : rehydrateCheckpointHttp(peerUrl, checkpoint, proof),
  };
}
