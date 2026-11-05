/** The argv layer: Commander option names mapped onto merge keys. */
import type { MergedNodeConfig, NodeConfigOverlay } from "./config-shape.js";

/** Map Commander camelCase option names → merge keys when source === "cli". */
export function pickNodeCliOverrides(
  getSource: (name: string) => string | undefined,
  options: Record<string, unknown>,
): NodeConfigOverlay {
  const out: NodeConfigOverlay = {};
  const assign = (cliName: string, key: keyof MergedNodeConfig): void => {
    if (getSource(cliName) !== "cli") return;
    const value = options[cliName];
    if (value === undefined) return;
    (out as Record<string, unknown>)[key] = value;
  };

  assign("host", "host");
  assign("port", "port");
  assign("dataDir", "dataDir");
  assign("executor", "executor");
  assign("ollamaUrl", "ollamaUrl");
  assign("model", "model");
  assign("cliAgentBinary", "cliAgentBinary");
  assign("cliAgentAgent", "cliAgentAgent");
  assign("cliAgentWorkspaceRoot", "cliAgentWorkspaceRoot");
  assign("cliAgentAllowedEnv", "cliAgentAllowedEnv");
  if (getSource("cliAgentTimeoutSeconds") === "cli" && options.cliAgentTimeoutSeconds !== undefined) {
    out.cliAgentTimeoutSeconds = String(options.cliAgentTimeoutSeconds);
  }
  assign("allowCliAgentPublic", "allowCliAgentPublic");
  assign("transport", "transport");
  assign("relay", "relay");
  assign("relayServer", "relayServer");
  assign("announce", "announceAddresses");
  assign("relayPeer", "relayPeers");
  if (getSource("relayDataLimitBytes") === "cli" && options.relayDataLimitBytes !== undefined) {
    out.relayDataLimitBytes = String(options.relayDataLimitBytes);
  }
  if (getSource("relayDurationLimitMs") === "cli" && options.relayDurationLimitMs !== undefined) {
    out.relayDurationLimitMs = String(options.relayDurationLimitMs);
  }
  if (getSource("relayMaxReservations") === "cli" && options.relayMaxReservations !== undefined) {
    out.relayMaxReservations = String(options.relayMaxReservations);
  }
  assign("autonat", "autoNat");
  if (getSource("libp2pPort") === "cli" && options.libp2pPort !== undefined) {
    out.libp2pPort = String(options.libp2pPort);
  }
  assign("dcutr", "dcutr");
  assign("gossip", "gossip");
  assign("dht", "dht");
  assign("bootstrap", "bootstrapPeers");
  assign("allowedPeer", "allowedPeers");
  assign("allowedIssuer", "allowedIssuers");
  assign("grantRoot", "trustedGrantRoots");
  assign("denySender", "deniedSenders");
  assign("trustedProxy", "trustedProxies");
  assign("maxConcurrentPerSender", "maxConcurrentPerSender");
  assign("maxRequestsPerMinutePerSender", "maxRequestsPerMinutePerSender");
  assign("maxConnectionsPerAddress", "maxConnectionsPerAddress");
  assign("maxConnections", "maxConnections");
  assign("requireCheckpointProof", "requireCheckpointProof");
  assign("grant", "grant");
  assign("requireAllowedIssuers", "requireAllowedIssuers");
  assign("allowOpenRehydrate", "allowOpenRehydrate");
  assign("checkpointToken", "checkpointToken");
  assign("allowOpenCheckpoints", "allowOpenCheckpoints");
  assign("insecure", "insecure");
  assign("tlsCert", "tlsCert");
  assign("tlsKey", "tlsKey");
  assign("mdns", "mdns");
  assign("mdnsHost", "mdnsHost");
  assign("mdnsPeers", "mdnsPeers");
  assign("nostr", "nostr");
  assign("nostrPeers", "nostrPeers");
  assign("logDir", "logDir");
  assign("logName", "logName");
  assign("logLevel", "logLevel");

  if (getSource("mdnsPeersTimeout") === "cli" && options.mdnsPeersTimeout !== undefined) {
    out.mdnsPeersTimeoutMs = Number(options.mdnsPeersTimeout);
  }
  if (getSource("nostrPeersTimeout") === "cli" && options.nostrPeersTimeout !== undefined) {
    out.nostrPeersTimeoutMs = Number(options.nostrPeersTimeout);
  }
  if (getSource("nostrRelay") === "cli" && Array.isArray(options.nostrRelay)) {
    out.nostrRelays = options.nostrRelay as string[];
  }
  if (getSource("nostrAnnouncer") === "cli" && Array.isArray(options.nostrAnnouncer)) {
    out.nostrAnnouncers = options.nostrAnnouncer as string[];
  }

  const peerCli = getSource("peer") === "cli";
  const publicPeerCli = getSource("publicPeer") === "cli";
  if (peerCli || publicPeerCli) {
    const owned = peerCli && Array.isArray(options.peer) ? (options.peer as string[]) : [];
    const pub =
      publicPeerCli && Array.isArray(options.publicPeer)
        ? (options.publicPeer as string[])
        : [];
    out.peers = [
      ...owned.map((baseUrl) => ({ baseUrl, trustProfile: "owned" as const })),
      ...pub.map((baseUrl) => ({ baseUrl, trustProfile: "public" as const })),
    ];
  }

  if (out.port !== undefined) out.port = String(out.port);

  // `--executor` is repeatable (ADR 0019), so this drops the whole value when
  // *any* name is unknown rather than when the value is not one known name.
  // Written as a scalar check it silently discarded every list, which is a
  // guard rejecting the shape it was meant to validate.
  if (out.executor !== undefined) {
    const named = Array.isArray(out.executor) ? out.executor : [out.executor];
    const known = new Set(["fake", "ollama", "cli-agent"]);
    if (named.length === 0 || named.some((kind) => !known.has(kind))) {
      delete out.executor;
    }
  }
  return out;
}
