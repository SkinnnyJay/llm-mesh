import type { NodeId } from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import type { createSqliteMeshStore } from "@mesh/session-sqlite";
import { createHttpPeerTransport } from "@mesh/transport-http";
import { isLibp2pAddress, toMultiaddr } from "./addresses.js";
import type { NodeCheckpointHooks } from "./checkpoint-hooks.js";
import type { describeNode } from "./executor-set.js";
import { type Libp2pBundle, loadLibp2p } from "./libp2p-bundle.js";
import type { ParsedStartNodeOptions } from "./options.js";
import { listenHost } from "./start-checks.js";

export interface TransportContext {
  options: ParsedStartNodeOptions;
  identity: IdentityProvider;
  identityPath: string;
  nodeId: NodeId;
  description: ReturnType<typeof describeNode>;
  hooks: NodeCheckpointHooks;
}

export interface NodeStatsSource {
  startedAtMs: number;
  baseUrl: () => string;
  sessionCount: ReturnType<typeof createSqliteMeshStore>["sessionCount"];
}

export function createNodeHttpTransport(
  context: TransportContext,
  stats: NodeStatsSource,
  tls: { cert: Buffer; key: Buffer } | undefined,
) {
  const { options, nodeId, description, hooks } = context;
  const { getCapabilities, attestation, getProfile } = description;
  return createHttpPeerTransport({
    host: options.host,
    port: options.port,
    nodeId,
    maxConnectionsPerAddress: options.maxConnectionsPerAddress,
    maxConnections: options.maxConnections,
    uncappedAddresses: options.trustedProxies,
    ...(tls !== undefined ? { https: tls } : {}),
    getCapabilities,
    getStats: async () => ({
      nodeId: nodeId as string,
      startedAtMs: stats.startedAtMs,
      baseUrl: stats.baseUrl(),
      sessionCount: await stats.sessionCount(),
      peerCount: options.peers.length,
      transport: options.transport,
    }),
    getAttestation: () => attestation.issue(),
    issueAttestation: (challenge) => attestation.issue({ challenge }),
    getProfile,
    ...hooks,
  });
}

function relayLimits(options: ParsedStartNodeOptions) {
  const { relayDataLimitBytes, relayDurationLimitMs, relayMaxReservations } = options;
  return {
    ...(relayDataLimitBytes === undefined ? {} : { relayDataLimitBytes }),
    ...(relayDurationLimitMs === undefined ? {} : { relayDurationLimitMs }),
    ...(relayMaxReservations === undefined ? {} : { relayMaxReservations }),
  };
}

export function createNodeLibp2p(context: TransportContext): Promise<Libp2pBundle> {
  const { options, identity, identityPath, description, hooks } = context;
  const { announceAddresses, bootstrapPeers, peers, dht } = options;
  const dhtSeeds =
    bootstrapPeers.length > 0
      ? bootstrapPeers
      : peers.map((peer) => peer.baseUrl).filter(isLibp2pAddress);

  return loadLibp2p({
    listenAddress: `/ip4/${listenHost(options.host)}/tcp/${options.libp2pPort}`,
    ...(announceAddresses.length > 0
      ? { announceAddresses: announceAddresses.map(toMultiaddr) }
      : {}),
    identityPath,
    identity,
    relay: options.relay,
    relayServer: options.relayServer,
    relayPeers: options.relayPeers.map(toMultiaddr),
    ...relayLimits(options),
    autoNat: options.autoNat,
    dcutr: options.dcutr,
    gossip: options.gossip,
    dht,
    ...(dht ? { bootstrapPeers: dhtSeeds.map(toMultiaddr) } : {}),
    allowedPeers: options.allowedPeers.map(toMultiaddr),
    getCapabilities: description.getCapabilities,
    ...hooks,
  });
}
