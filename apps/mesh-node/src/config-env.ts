import type { NodeConfigOverlay } from "./config-shape.js";

type Mapping = readonly [variable: string, key: keyof NodeConfigOverlay];

/** Copied as written. */
const TEXT_VARIABLES: readonly Mapping[] = [
  ["MESH_NODE_HOST", "host"],
  ["MESH_NODE_PORT", "port"],
  ["MESH_DATA_DIR", "dataDir"],
  ["MESH_OLLAMA_URL", "ollamaUrl"],
  ["MESH_OLLAMA_MODEL", "model"],
  ["MESH_RELAY_DATA_LIMIT_BYTES", "relayDataLimitBytes"],
  ["MESH_RELAY_DURATION_LIMIT_MS", "relayDurationLimitMs"],
  ["MESH_RELAY_MAX_RESERVATIONS", "relayMaxReservations"],
  ["MESH_NODE_GRANT", "grant"],
  ["MESH_MAX_REQUESTS_PER_MINUTE_PER_SENDER", "maxRequestsPerMinutePerSender"],
  ["MESH_MAX_CONCURRENT_PER_SENDER", "maxConcurrentPerSender"],
  ["MESH_MAX_CONNECTIONS_PER_ADDRESS", "maxConnectionsPerAddress"],
  ["MESH_MAX_CONNECTIONS", "maxConnections"],
  ["MESH_CHECKPOINT_TOKEN", "checkpointToken"],
  ["MESH_LOG_DIR", "logDir"],
  ["MESH_LOG_NAME", "logName"],
  ["MESH_LOG_LEVEL", "logLevel"],
];

/** Comma separated. */
const LIST_VARIABLES: readonly Mapping[] = [
  ["MESH_ALLOWED_PEERS", "allowedPeers"],
  ["MESH_BOOTSTRAP_PEERS", "bootstrapPeers"],
  ["MESH_NOSTR_RELAYS", "nostrRelays"],
  ["MESH_NOSTR_ANNOUNCERS", "nostrAnnouncers"],
  ["MESH_ALLOWED_ISSUERS", "allowedIssuers"],
  ["MESH_GRANT_ROOTS", "trustedGrantRoots"],
  ["MESH_DENIED_SENDERS", "deniedSenders"],
  ["MESH_TRUSTED_PROXIES", "trustedProxies"],
  ["MESH_EXECUTOR", "executor"],
];

/** On only when set to "1". */
const FLAG_VARIABLES: readonly Mapping[] = [
  ["MESH_AUTONAT", "autoNat"],
  ["MESH_DCUTR", "dcutr"],
  ["MESH_DHT", "dht"],
  ["MESH_REQUIRE_CHECKPOINT_PROOF", "requireCheckpointProof"],
  ["MESH_REQUIRE_CHECKPOINT_ISSUERS", "requireAllowedIssuers"],
];

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function isPresent(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return typeof value === "string" ? value : undefined;
}

function copy(
  out: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  mappings: readonly Mapping[],
  convert: (value: string) => unknown,
): void {
  for (const [variable, key] of mappings) {
    const value = isPresent(env, variable);
    if (value !== undefined) out[key] = convert(value);
  }
}

/** Only MESH_* keys actually present in the environment (after loadMeshEnv). */
export function presentNodeEnvOverrides(env: NodeJS.ProcessEnv = process.env): NodeConfigOverlay {
  const out: Record<string, unknown> = {};
  copy(out, env, TEXT_VARIABLES, (value) => value);
  copy(out, env, LIST_VARIABLES, splitList);
  copy(out, env, FLAG_VARIABLES, (value) => value === "1");
  return out as NodeConfigOverlay;
}
