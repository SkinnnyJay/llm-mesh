import { createMdnsDiscovery } from "@mesh/discovery-mdns";
import { createNostrDiscovery } from "@mesh/discovery-nostr";
import type { IdentityProvider } from "@mesh/identity";
import type { MeshLogger } from "@mesh/logging";
import { mergeDiscoveredPeers, realBrowse, realNostrBrowse } from "./discovery.js";
import type { Disposers } from "./disposers.js";
import type { Libp2pBundle } from "./libp2p-bundle.js";
import type { ParsedStartNodeOptions } from "./options.js";

export interface AnnounceContext {
  options: ParsedStartNodeOptions;
  identity: IdentityProvider;
  nodeId: string;
  logger: MeshLogger;
  disposers: Disposers;
  libp2p: Libp2pBundle | null;
  httpBaseUrl: string | null;
  baseUrl: string;
}

async function advertiseMdns(context: AnnounceContext, httpBaseUrl: string): Promise<void> {
  const { options, nodeId, disposers } = context;
  const mdnsDiscovery = createMdnsDiscovery({
    nodeId,
    port: Number(new URL(httpBaseUrl).port),
    host: options.mdnsHost ?? options.host,
  });
  disposers.add(() => mdnsDiscovery.close());
  await mdnsDiscovery.advertise();
}

async function advertiseNostr(context: AnnounceContext): Promise<string[]> {
  const { options, identity, nodeId, logger, disposers, libp2p, baseUrl } = context;
  const relayed = (libp2p?.transport.multiaddrs() ?? []).find((address) =>
    address.includes("/p2p-circuit"),
  );
  const announcer = createNostrDiscovery({
    relays: options.nostrRelays,
    nodeId,
    baseUrl: relayed ?? baseUrl,
    identity,
  });
  disposers.add(() => announcer.close());
  try {
    return await announcer.advertise();
  } catch (error) {
    logger.warn({
      event: "nostr.advertise_failed",
      relayCount: options.nostrRelays.length,
      reason: (error as Error).message,
    });
    return [];
  }
}

/**
 * Announces this node and learns peers, once its listeners are bound. Resolves
 * to the relays that accepted the nostr announcement.
 */
export async function announceAndDiscover(context: AnnounceContext): Promise<string[]> {
  const { options, nodeId, httpBaseUrl, baseUrl } = context;
  const self = { selfNodeId: nodeId, selfBaseUrl: baseUrl };

  if (options.mdns && httpBaseUrl !== null) await advertiseMdns(context, httpBaseUrl);

  if (options.mdnsPeers) {
    await mergeDiscoveredPeers(options.peers, {
      browse: options.browsePeers ?? realBrowse(nodeId),
      timeoutMs: options.mdnsPeersTimeoutMs,
      ...self,
    });
  }

  const accepted = options.nostr ? await advertiseNostr(context) : [];

  if (options.nostrPeers) {
    await mergeDiscoveredPeers(options.peers, {
      browse:
        options.browseNostrPeers ??
        realNostrBrowse(options.nostrRelays, nodeId, baseUrl, options.nostrAnnouncers),
      timeoutMs: options.nostrPeersTimeoutMs,
      ...self,
    });
  }
  return accepted;
}
