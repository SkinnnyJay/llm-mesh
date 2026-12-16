import type { Libp2p } from "@libp2p/interface";
import { peerIdFromString } from "@libp2p/peer-id";
import type { IncomingExecuteHandler } from "@mesh/protocol";
import { pickDialAddress } from "./addresses.js";
import { getPubSub } from "./capability-gossip.js";
import { subscribeCapabilityRecords } from "./gossip.js";
import { createLazyHost, type LazyHost } from "./host.js";
import { dialBootstrapPeers, joinCapabilityGossip } from "./listen-setup.js";
import { dialPeer, requestPeer } from "./outbound.js";
import { registerProtocolHandlers } from "./protocol-handlers.js";
import type { Libp2pPeerTransport, Libp2pPeerTransportOptions } from "./types.js";

/**
 * Circuit listen needs a live relay. If reservation fails, keep the direct
 * listener — losing local service because a hop is down would make an optional
 * reachability aid into a hard dependency.
 */
async function startListeners(
  host: LazyHost,
  options: Libp2pPeerTransportOptions,
  listenAddress: string,
): Promise<Libp2p> {
  const relayListen = (options.relayPeers ?? []).map((relay) => `${relay}/p2p-circuit`);
  if (relayListen.length > 0 && options.relay !== true) {
    throw new Error(
      "mesh libp2p transport: relayPeers needs the circuit-relay transport; pass relay: true",
    );
  }
  try {
    return await host.ensure(
      relayListen.length > 0 ? [listenAddress, ...relayListen] : [listenAddress],
    );
  } catch (error) {
    if (relayListen.length === 0) throw error;
    return await host.ensure([listenAddress]);
  }
}

async function listen(
  host: LazyHost,
  options: Libp2pPeerTransportOptions,
  handler: IncomingExecuteHandler,
): Promise<{ baseUrl: string }> {
  const listenAddress = options.listenAddress ?? "/ip4/127.0.0.1/tcp/0";
  if (host.current() !== null) {
    throw new Error("libp2p transport: listen() must be the first call");
  }
  const libp2p = await startListeners(host, options, listenAddress);
  await registerProtocolHandlers(libp2p, options, handler);
  joinCapabilityGossip(libp2p, options);
  await dialBootstrapPeers(libp2p, options.bootstrapPeers ?? []);

  const address = libp2p.getMultiaddrs().at(0);
  if (address === undefined) {
    throw new Error(`libp2p transport: no listen address for ${listenAddress}`);
  }
  return { baseUrl: address.toString() };
}

/**
 * A second {@link PeerTransport} implementation, proving the port is not
 * HTTP-shaped. `baseUrl` is a dialable multiaddr including the peer id, e.g.
 * `/ip4/127.0.0.1/tcp/54321/p2p/12D3Koo...`.
 */
export function createLibp2pPeerTransport(
  options: Libp2pPeerTransportOptions = {},
): Libp2pPeerTransport {
  const host = createLazyHost(options);

  return {
    listen: (handler) => listen(host, options, handler),
    dial: (baseUrl) => dialPeer(host, options, baseUrl),
    request: (address, protocol, payload) => requestPeer(host, options, address, protocol, payload),

    async findPeer(peerId, findOptions) {
      const node = host.current();
      if (node === null) throw new Error("libp2p transport: not started");
      if (options.dht !== true) throw new Error("libp2p transport: dht not enabled");

      const info = await node.peerRouting
        .findPeer(peerIdFromString(peerId), findOptions)
        .catch(() => null);
      const picked = pickDialAddress(info?.multiaddrs ?? [], peerId);
      return picked?.toString() ?? null;
    },

    multiaddrs() {
      const node = host.current();
      return node === null ? [] : node.getMultiaddrs().map((address) => address.toString());
    },

    subscribeCapabilities(onRecord) {
      const node = host.current();
      if (node === null) throw new Error("libp2p transport: not started");
      const pubsub = getPubSub(node);
      if (pubsub === null) throw new Error("libp2p transport: gossip not enabled");

      return subscribeCapabilityRecords(pubsub, onRecord);
    },

    close: () => host.close(),
  };
}
