import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { autoNAT } from "@libp2p/autonat";
import { circuitRelayServer, circuitRelayTransport } from "@libp2p/circuit-relay-v2";
import { dcutr } from "@libp2p/dcutr";
import { gossipsub } from "@libp2p/gossipsub";
import { identify } from "@libp2p/identify";
import type { Libp2p, PrivateKey } from "@libp2p/interface";
import { kadDHT, passthroughMapper } from "@libp2p/kad-dht";
import { ping } from "@libp2p/ping";
import { tcp } from "@libp2p/tcp";
import { loadOrCreateIdentitySeed } from "@mesh/identity";
import { createLibp2p, type ServiceFactoryMap } from "libp2p";
import { allowlistGater, createLibp2pPrivateKeyFromSeed } from "./peer-ids.js";
import { KAD_DHT_PROTOCOL, type Libp2pPeerTransportOptions } from "./types.js";

async function resolvePrivateKey(
  options: Libp2pPeerTransportOptions,
): Promise<PrivateKey | undefined> {
  if (options.privateKey !== undefined) {
    return options.privateKey;
  }
  if (options.seed !== undefined) {
    return createLibp2pPrivateKeyFromSeed(options.seed);
  }
  if (options.identityPath !== undefined) {
    return createLibp2pPrivateKeyFromSeed(await loadOrCreateIdentitySeed(options.identityPath));
  }
  return undefined;
}

function relayServerService(options: Libp2pPeerTransportOptions) {
  const { relayDataLimitBytes, relayDurationLimitMs, relayMaxReservations } = options;
  return circuitRelayServer({
    reservations: {
      ...(relayDataLimitBytes !== undefined
        ? { defaultDataLimit: BigInt(relayDataLimitBytes) }
        : {}),
      ...(relayDurationLimitMs !== undefined ? { defaultDurationLimit: relayDurationLimitMs } : {}),
      ...(relayMaxReservations !== undefined ? { maxReservations: relayMaxReservations } : {}),
    },
  });
}

function dhtServices() {
  return {
    ping: ping(),
    dht: kadDHT({
      protocol: KAD_DHT_PROTOCOL,
      // A mesh runs on loopback and LANs as readily as on the internet, and
      // the default mapper drops private addresses, which would leave every
      // such peer unreachable via the DHT.
      peerInfoMapper: passthroughMapper,
      // Auto-switching to server mode waits for a publicly dialable address,
      // so a LAN-only mesh would be all clients and answer no queries. Joining
      // the mesh DHT means serving it.
      clientMode: false,
    }),
  };
}

function gossipService() {
  return gossipsub({
    emitSelf: false,
    allowPublishToZeroTopicPeers: true,
    floodPublish: true,
  });
}

function buildServices(options: Libp2pPeerTransportOptions): Record<string, unknown> {
  const needsIdentify = [
    options.relay,
    options.gossip,
    options.autoNat,
    options.dcutr,
    options.dht,
  ].includes(true);
  return {
    ...(needsIdentify ? { identify: identify() } : {}),
    ...(options.relayServer === true ? { circuitRelay: relayServerService(options) } : {}),
    ...(options.autoNat === true ? { autoNat: autoNAT() } : {}),
    ...(options.dcutr === true ? { dcutr: dcutr() } : {}),
    ...(options.dht === true ? dhtServices() : {}),
    ...(options.gossip === true ? { pubsub: gossipService() } : {}),
  };
}

export async function createNode(
  options: Libp2pPeerTransportOptions,
  listen: string[],
  allowedPeers: Set<string>,
): Promise<Libp2p> {
  const privateKey = await resolvePrivateKey(options);
  const services = buildServices(options);
  const announce = options.announceAddresses ?? [];
  return await createLibp2p({
    addresses: { listen, ...(announce.length === 0 ? {} : { announce: [...announce] }) },
    transports: options.relay === true ? [tcp(), circuitRelayTransport()] : [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    ...(allowedPeers.size === 0 ? {} : { connectionGater: allowlistGater(allowedPeers) }),
    ...(Object.keys(services).length === 0 ? {} : { services: services as ServiceFactoryMap }),
    ...(privateKey === undefined ? {} : { privateKey }),
  });
}
