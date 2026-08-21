/** Peer announcements: the browse seams, the health probe, and the merge. */
import { createMdnsDiscovery } from "@mesh/discovery-mdns";
import { createNostrDiscovery } from "@mesh/discovery-nostr";
import { fetchWithTimeout } from "@mesh/transport-http";
import { isLibp2pAddress } from "./addresses.js";
import type { TrustProfile } from "@mesh/protocol";

/** How long a peer has to answer /health before the merge drops it. */
const HEALTH_PROBE_TIMEOUT_MS = 300;


export interface PeerAnnouncement {
  baseUrl: string;
  nodeId?: string;
}

/**
 * The signal ends the browse. Both discovery adapters stop their iterator when
 * it fires, which is what lets the merge below finish without cancelling an
 * iterator whose `next()` is still pending — a `return()` queued behind a
 * pending `next()` never runs.
 */
export type BrowsePeers = (signal: AbortSignal) => AsyncIterable<PeerAnnouncement>;


export async function healthProbe(baseUrl: string): Promise<boolean> {
  // libp2p peers have no cheap health route; a failed dial retires them instead.
  if (isLibp2pAddress(baseUrl)) return true;
  try {
    const res = await fetchWithTimeout(`${baseUrl}/health`, {}, HEALTH_PROBE_TIMEOUT_MS);
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}


export function realBrowse(nodeId: string): BrowsePeers {
  return async function* browse(signal: AbortSignal) {
    const discovery = createMdnsDiscovery({ nodeId, port: 0 });
    try {
      yield* discovery.browse(signal);
    } finally {
      await discovery.close();
    }
  };
}

/**
 * Reads mesh announcements off the operator's relays. Only announcements whose
 * node id re-derives from the key that signed them get this far — the adapter
 * drops the rest — so a relay cannot invent a peer under a known node id.
 */
export function realNostrBrowse(
  relays: string[],
  nodeId: string,
  baseUrl: string,
): BrowsePeers {
  return async function* browse(signal: AbortSignal) {
    const discovery = createNostrDiscovery({ relays, nodeId, baseUrl });
    try {
      yield* discovery.browse(signal);
    } finally {
      await discovery.close();
    }
  };
}

/**
 * Appends discovered peers to `peers` in place, so the node picks them up on
 * the next request. Skips this node's own advertisement (which would make it
 * forward work to itself) and any address already configured statically.
 *
 * An advertisement is a claim anyone on the LAN — or anyone with a relay
 * connection — can make, and even a verified signature only proves which key
 * said it. So discovered peers join as `public` and never receive private work.
 * Promoting one to `owned` is an explicit `--peer` decision.
 */
export async function mergeDiscoveredPeers(
  peers: Array<{ baseUrl: string; trustProfile: TrustProfile }>,
  options: {
    browse: BrowsePeers;
    timeoutMs: number;
    selfNodeId: string;
    selfBaseUrl: string;
  },
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    for await (const peer of options.browse(controller.signal)) {
      if (peer.nodeId === options.selfNodeId) continue;
      if (peer.baseUrl === options.selfBaseUrl) continue;
      if (peers.some((existing) => existing.baseUrl === peer.baseUrl)) continue;
      peers.push({ baseUrl: peer.baseUrl, trustProfile: "public" });
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
