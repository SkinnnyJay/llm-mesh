import type { MeshLogger } from "@mesh/logging";
import type { MergedNodeConfig } from "./config-shape.js";
import type { StartNodeOptions } from "./options.js";

function listenerOptions(merged: MergedNodeConfig) {
  return {
    host: merged.host,
    port: Number(merged.port),
    maxConcurrentPerSender: Number(merged.maxConcurrentPerSender),
    maxRequestsPerMinutePerSender: Number(merged.maxRequestsPerMinutePerSender),
    maxConnectionsPerAddress: Number(merged.maxConnectionsPerAddress),
    maxConnections: Number(merged.maxConnections),
    insecure: merged.insecure,
    ...(merged.tlsCert !== undefined ? { tlsCertPath: merged.tlsCert } : {}),
    ...(merged.tlsKey !== undefined ? { tlsKeyPath: merged.tlsKey } : {}),
  };
}

function executorOptions(merged: MergedNodeConfig) {
  return {
    dataDir: merged.dataDir,
    executor: merged.executor,
    ollamaUrl: merged.ollamaUrl,
    model: merged.model,
    allowCliAgentPublic: merged.allowCliAgentPublic,
    ...(merged.cliAgentBinary !== undefined ? { cliAgentBinary: merged.cliAgentBinary } : {}),
    ...(merged.cliAgentAgent !== undefined ? { cliAgentAgent: merged.cliAgentAgent } : {}),
    ...(merged.cliAgentWorkspaceRoot !== undefined
      ? { cliAgentWorkspaceRoot: merged.cliAgentWorkspaceRoot }
      : {}),
    ...(merged.cliAgentAllowedEnv !== undefined && merged.cliAgentAllowedEnv.length > 0
      ? { cliAgentAllowedEnv: merged.cliAgentAllowedEnv }
      : {}),
    ...(merged.cliAgentTimeoutSeconds !== undefined
      ? { cliAgentTimeoutSeconds: Number(merged.cliAgentTimeoutSeconds) }
      : {}),
  };
}

function libp2pOptions(merged: MergedNodeConfig) {
  return {
    peers: merged.peers,
    transport: merged.transport,
    libp2pPort: Number(merged.libp2pPort),
    announceAddresses: merged.announceAddresses,
    relay: merged.relay,
    relayServer: merged.relayServer,
    relayPeers: merged.relayPeers,
    ...(merged.relayDataLimitBytes === undefined
      ? {}
      : { relayDataLimitBytes: Number(merged.relayDataLimitBytes) }),
    ...(merged.relayDurationLimitMs === undefined
      ? {}
      : { relayDurationLimitMs: Number(merged.relayDurationLimitMs) }),
    ...(merged.relayMaxReservations === undefined
      ? {}
      : { relayMaxReservations: Number(merged.relayMaxReservations) }),
    autoNat: merged.autoNat,
    dcutr: merged.dcutr,
    gossip: merged.gossip,
    dht: merged.dht,
    bootstrapPeers: merged.bootstrapPeers,
  };
}

function trustOptions(merged: MergedNodeConfig) {
  return {
    allowedPeers: merged.allowedPeers,
    allowedCheckpointIssuers: merged.allowedIssuers,
    trustedGrantRoots: merged.trustedGrantRoots,
    deniedSenders: merged.deniedSenders,
    trustedProxies: merged.trustedProxies,
    requireCheckpointProof: merged.requireCheckpointProof,
    ...(merged.grant === undefined ? {} : { grant: merged.grant }),
    requireAllowedIssuers: merged.requireAllowedIssuers,
    allowOpenRehydrate: merged.allowOpenRehydrate,
    ...(merged.checkpointToken === undefined ? {} : { checkpointToken: merged.checkpointToken }),
    allowOpenCheckpoints: merged.allowOpenCheckpoints,
  };
}

function discoveryOptions(merged: MergedNodeConfig) {
  return {
    mdns: merged.mdns,
    ...(merged.mdnsHost === undefined ? {} : { mdnsHost: merged.mdnsHost }),
    mdnsPeers: merged.mdnsPeers,
    mdnsPeersTimeoutMs: merged.mdnsPeersTimeoutMs,
    nostrRelays: merged.nostrRelays,
    nostr: merged.nostr,
    nostrPeers: merged.nostrPeers,
    nostrPeersTimeoutMs: merged.nostrPeersTimeoutMs,
    nostrAnnouncers: merged.nostrAnnouncers,
  };
}

export function toStartOptions(merged: MergedNodeConfig, logger: MeshLogger): StartNodeOptions {
  return {
    logger,
    ...listenerOptions(merged),
    ...executorOptions(merged),
    ...libp2pOptions(merged),
    ...trustOptions(merged),
    ...discoveryOptions(merged),
  };
}
