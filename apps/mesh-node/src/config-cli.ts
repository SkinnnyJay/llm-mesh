import type { MergedNodeConfig, NodeConfigOverlay } from "./config-shape.js";
import { EXECUTOR_KINDS } from "./options.js";

type Mapping = readonly [cliName: string, key: keyof MergedNodeConfig];

/** Copied as Commander parsed them. */
const PASSED_THROUGH: readonly Mapping[] = [
  ["host", "host"],
  ["port", "port"],
  ["dataDir", "dataDir"],
  ["executor", "executor"],
  ["ollamaUrl", "ollamaUrl"],
  ["model", "model"],
  ["cliAgentBinary", "cliAgentBinary"],
  ["cliAgentAgent", "cliAgentAgent"],
  ["cliAgentWorkspaceRoot", "cliAgentWorkspaceRoot"],
  ["cliAgentAllowedEnv", "cliAgentAllowedEnv"],
  ["allowCliAgentPublic", "allowCliAgentPublic"],
  ["transport", "transport"],
  ["relay", "relay"],
  ["relayServer", "relayServer"],
  ["announce", "announceAddresses"],
  ["relayPeer", "relayPeers"],
  ["autonat", "autoNat"],
  ["dcutr", "dcutr"],
  ["gossip", "gossip"],
  ["dht", "dht"],
  ["bootstrap", "bootstrapPeers"],
  ["allowedPeer", "allowedPeers"],
  ["allowedIssuer", "allowedIssuers"],
  ["grantRoot", "trustedGrantRoots"],
  ["denySender", "deniedSenders"],
  ["trustedProxy", "trustedProxies"],
  ["maxConcurrentPerSender", "maxConcurrentPerSender"],
  ["maxRequestsPerMinutePerSender", "maxRequestsPerMinutePerSender"],
  ["maxConnectionsPerAddress", "maxConnectionsPerAddress"],
  ["maxConnections", "maxConnections"],
  ["requireCheckpointProof", "requireCheckpointProof"],
  ["grant", "grant"],
  ["requireAllowedIssuers", "requireAllowedIssuers"],
  ["allowOpenRehydrate", "allowOpenRehydrate"],
  ["checkpointToken", "checkpointToken"],
  ["allowOpenCheckpoints", "allowOpenCheckpoints"],
  ["insecure", "insecure"],
  ["tlsCert", "tlsCert"],
  ["tlsKey", "tlsKey"],
  ["mdns", "mdns"],
  ["mdnsHost", "mdnsHost"],
  ["mdnsPeers", "mdnsPeers"],
  ["nostr", "nostr"],
  ["nostrPeers", "nostrPeers"],
  ["logDir", "logDir"],
  ["logName", "logName"],
  ["logLevel", "logLevel"],
];

const AS_STRING: readonly Mapping[] = [
  ["cliAgentTimeoutSeconds", "cliAgentTimeoutSeconds"],
  ["relayDataLimitBytes", "relayDataLimitBytes"],
  ["relayDurationLimitMs", "relayDurationLimitMs"],
  ["relayMaxReservations", "relayMaxReservations"],
  ["libp2pPort", "libp2pPort"],
];

const AS_NUMBER: readonly Mapping[] = [
  ["mdnsPeersTimeout", "mdnsPeersTimeoutMs"],
  ["nostrPeersTimeout", "nostrPeersTimeoutMs"],
];

const AS_LIST: readonly Mapping[] = [
  ["nostrRelay", "nostrRelays"],
  ["nostrAnnouncer", "nostrAnnouncers"],
];

const EXECUTOR_NAMES = new Set<string>(EXECUTOR_KINDS);

type FromCli = (cliName: string) => unknown;

function copy(
  out: Record<string, unknown>,
  mappings: readonly Mapping[],
  fromCli: FromCli,
  convert: (value: unknown) => unknown,
): void {
  for (const [cliName, key] of mappings) {
    const value = fromCli(cliName);
    if (value === undefined) continue;
    const converted = convert(value);
    if (converted !== undefined) out[key] = converted;
  }
}

function peerList(fromCli: FromCli): NodeConfigOverlay["peers"] {
  const owned = fromCli("peer");
  const open = fromCli("publicPeer");
  const listed = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : []);
  return [
    ...listed(owned).map((baseUrl) => ({ baseUrl, trustProfile: "owned" as const })),
    ...listed(open).map((baseUrl) => ({ baseUrl, trustProfile: "public" as const })),
  ];
}

/** An unknown executor name is dropped so a lower-precedence source supplies one. */
function isKnownExecutorList(executor: unknown): boolean {
  const named = Array.isArray(executor) ? executor : [executor];
  return named.length > 0 && named.every((kind) => EXECUTOR_NAMES.has(kind as string));
}

/** Map Commander camelCase option names → merge keys when source === "cli". */
export function pickNodeCliOverrides(
  getSource: (name: string) => string | undefined,
  options: Record<string, unknown>,
): NodeConfigOverlay {
  const fromCli: FromCli = (cliName) =>
    getSource(cliName) === "cli" ? options[cliName] : undefined;
  const out: Record<string, unknown> = {};

  copy(out, PASSED_THROUGH, fromCli, (value) => value);
  copy(out, AS_STRING, fromCli, String);
  copy(out, AS_NUMBER, fromCli, Number);
  copy(out, AS_LIST, fromCli, (value) => (Array.isArray(value) ? value : undefined));
  if (getSource("peer") === "cli" || getSource("publicPeer") === "cli") {
    out.peers = peerList(fromCli);
  }
  if (out.port !== undefined) out.port = String(out.port);
  if (out.executor !== undefined && !isKnownExecutorList(out.executor)) delete out.executor;
  return out as NodeConfigOverlay;
}
