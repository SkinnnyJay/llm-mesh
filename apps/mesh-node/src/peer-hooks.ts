import type { createInProcessNode } from "@mesh/node-core";
import { DEFAULT_TRUST_PROFILE, type TrustProfile } from "@mesh/protocol";
import {
  type createHttpPeerTransport,
  fetchCapabilities,
  fetchCheckpointHttp,
  rehydrateCheckpointHttp,
} from "@mesh/transport-http";
import { isLibp2pAddress, isLoopback, toMultiaddr } from "./addresses.js";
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

/**
 * The export secret goes only to an owned peer over a channel that keeps it
 * private (https, libp2p's Noise, or loopback): a public or discovered peer
 * would otherwise learn a credential that opens this node's own export route.
 */
function mayReceiveToken(peerUrl: string, trustProfile: TrustProfile): boolean {
  if (trustProfile !== "owned") return false;
  if (isLibp2pAddress(peerUrl)) return true;
  const url = new URL(peerUrl);
  return url.protocol === "https:" || isLoopback(url.hostname.replace(/^\[|\]$/g, ""));
}

/** How the node reaches a peer, choosing the transport from the shape of its address. */
export function createPeerHooks(links: PeerLinks): PeerHooks {
  const { http, libp2p, gossiped, checkpointToken } = links;
  const authFor = (peerUrl: string, trustProfile: TrustProfile) =>
    checkpointToken === undefined || !mayReceiveToken(peerUrl, trustProfile)
      ? undefined
      : { token: checkpointToken };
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
    fetchPeerCheckpoint: (peerUrl, sessionId, trustProfile = DEFAULT_TRUST_PROFILE) => {
      const auth = authFor(peerUrl, trustProfile);
      return isLibp2pAddress(peerUrl)
        ? requireLibp2p(libp2p, peerUrl).fetchCheckpoint(toMultiaddr(peerUrl), sessionId, auth)
        : fetchCheckpointHttp(peerUrl, sessionId, auth);
    },
    pushPeerCheckpoint: (peerUrl, checkpoint, proof, grant) =>
      isLibp2pAddress(peerUrl)
        ? requireLibp2p(libp2p, peerUrl).rehydrateCheckpoint(
            toMultiaddr(peerUrl),
            checkpoint,
            proof,
            grant,
          )
        : rehydrateCheckpointHttp(peerUrl, checkpoint, proof, grant),
  };
}
