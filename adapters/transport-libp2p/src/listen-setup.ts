import type { Libp2p } from "@libp2p/interface";
import { multiaddr } from "@multiformats/multiaddr";
import { getPubSub, publishLocalCapabilities } from "./capability-gossip.js";
import { GOSSIP_CAPABILITIES_TOPIC } from "./gossip.js";
import { BOOTSTRAP_DIAL_TIMEOUT_MS, type Libp2pPeerTransportOptions } from "./types.js";

type SubscriptionChange = CustomEvent<{
  subscriptions: Array<{ topic: string; subscribe: boolean }>;
}>;

/** Publishes this node's capabilities whenever a peer joins the gossip topic. */
export function joinCapabilityGossip(libp2p: Libp2p, options: Libp2pPeerTransportOptions): void {
  if (options.gossip !== true || options.identity === undefined) return;
  const pubsub = getPubSub(libp2p);
  if (pubsub === null) return;
  pubsub.subscribe(GOSSIP_CAPABILITIES_TOPIC);
  pubsub.addEventListener("subscription-change", (event: SubscriptionChange) => {
    const topicSubs = event.detail.subscriptions ?? [];
    const interested = topicSubs.some((s) => s.topic === GOSSIP_CAPABILITIES_TOPIC && s.subscribe);
    if (interested) {
      void publishLocalCapabilities(libp2p, options);
    }
  });
}

export async function dialBootstrapPeers(libp2p: Libp2p, peers: readonly string[]): Promise<void> {
  for (const peer of peers) {
    try {
      await libp2p.dial(multiaddr(peer), {
        signal: AbortSignal.timeout(BOOTSTRAP_DIAL_TIMEOUT_MS),
      });
    } catch {
      // An offline bootstrap peer must not stop the node serving its own work.
    }
  }
}
