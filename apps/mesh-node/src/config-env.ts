/** The MESH_* layer: only variables actually present in the environment. */
import type { NodeConfigOverlay } from "./config-shape.js";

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

/** Only MESH_* keys actually present in the environment (after loadMeshEnv). */
export function presentNodeEnvOverrides(
  env: NodeJS.ProcessEnv = process.env,
): NodeConfigOverlay {
  const out: NodeConfigOverlay = {};
  const host = isPresent(env, "MESH_NODE_HOST");
  if (host !== undefined) out.host = host;
  const port = isPresent(env, "MESH_NODE_PORT");
  if (port !== undefined) out.port = port;
  const dataDir = isPresent(env, "MESH_DATA_DIR");
  if (dataDir !== undefined) out.dataDir = dataDir;
  const ollamaUrl = isPresent(env, "MESH_OLLAMA_URL");
  if (ollamaUrl !== undefined) out.ollamaUrl = ollamaUrl;
  const model = isPresent(env, "MESH_OLLAMA_MODEL");
  if (model !== undefined) out.model = model;
  const allowedPeers = isPresent(env, "MESH_ALLOWED_PEERS");
  if (allowedPeers !== undefined) out.allowedPeers = splitList(allowedPeers);
  if (isPresent(env, "MESH_AUTONAT") !== undefined) {
    out.autoNat = env.MESH_AUTONAT === "1";
  }
  if (isPresent(env, "MESH_DCUTR") !== undefined) {
    out.dcutr = env.MESH_DCUTR === "1";
  }
  if (isPresent(env, "MESH_DHT") !== undefined) {
    out.dht = env.MESH_DHT === "1";
  }
  const relayDataLimitBytes = isPresent(env, "MESH_RELAY_DATA_LIMIT_BYTES");
  if (relayDataLimitBytes !== undefined) out.relayDataLimitBytes = relayDataLimitBytes;
  const relayDurationLimitMs = isPresent(env, "MESH_RELAY_DURATION_LIMIT_MS");
  if (relayDurationLimitMs !== undefined) out.relayDurationLimitMs = relayDurationLimitMs;
  const relayMaxReservations = isPresent(env, "MESH_RELAY_MAX_RESERVATIONS");
  if (relayMaxReservations !== undefined) out.relayMaxReservations = relayMaxReservations;
  const bootstrapPeers = isPresent(env, "MESH_BOOTSTRAP_PEERS");
  if (bootstrapPeers !== undefined) out.bootstrapPeers = splitList(bootstrapPeers);
  const nostrRelays = isPresent(env, "MESH_NOSTR_RELAYS");
  if (nostrRelays !== undefined) out.nostrRelays = splitList(nostrRelays);
  const nostrAnnouncers = isPresent(env, "MESH_NOSTR_ANNOUNCERS");
  if (nostrAnnouncers !== undefined) out.nostrAnnouncers = splitList(nostrAnnouncers);
  const allowedIssuers = isPresent(env, "MESH_ALLOWED_ISSUERS");
  if (allowedIssuers !== undefined) out.allowedIssuers = splitList(allowedIssuers);
  const grantRoots = isPresent(env, "MESH_GRANT_ROOTS");
  if (grantRoots !== undefined) out.trustedGrantRoots = splitList(grantRoots);
  const deniedSenders = isPresent(env, "MESH_DENIED_SENDERS");
  if (deniedSenders !== undefined) out.deniedSenders = splitList(deniedSenders);
  const trustedProxies = isPresent(env, "MESH_TRUSTED_PROXIES");
  if (trustedProxies !== undefined) out.trustedProxies = splitList(trustedProxies);
  if (isPresent(env, "MESH_REQUIRE_CHECKPOINT_PROOF") !== undefined) {
    out.requireCheckpointProof = env.MESH_REQUIRE_CHECKPOINT_PROOF === "1";
  }
  const executor = isPresent(env, "MESH_EXECUTOR");
  if (executor !== undefined) out.executor = splitList(executor) as never;
  const nodeGrant = isPresent(env, "MESH_NODE_GRANT");
  if (nodeGrant !== undefined) out.grant = nodeGrant;
  const perMinute = isPresent(env, "MESH_MAX_REQUESTS_PER_MINUTE_PER_SENDER");
  if (perMinute !== undefined) out.maxRequestsPerMinutePerSender = perMinute;
  const perSender = isPresent(env, "MESH_MAX_CONCURRENT_PER_SENDER");
  if (perSender !== undefined) out.maxConcurrentPerSender = perSender;
  const perAddress = isPresent(env, "MESH_MAX_CONNECTIONS_PER_ADDRESS");
  if (perAddress !== undefined) out.maxConnectionsPerAddress = perAddress;
  const connections = isPresent(env, "MESH_MAX_CONNECTIONS");
  if (connections !== undefined) out.maxConnections = connections;
  if (isPresent(env, "MESH_REQUIRE_CHECKPOINT_ISSUERS") !== undefined) {
    out.requireAllowedIssuers = env.MESH_REQUIRE_CHECKPOINT_ISSUERS === "1";
  }
  const checkpointToken = isPresent(env, "MESH_CHECKPOINT_TOKEN");
  if (checkpointToken !== undefined) out.checkpointToken = checkpointToken;
  const logDir = isPresent(env, "MESH_LOG_DIR");
  if (logDir !== undefined) out.logDir = logDir;
  const logName = isPresent(env, "MESH_LOG_NAME");
  if (logName !== undefined) out.logName = logName;
  const logLevel = isPresent(env, "MESH_LOG_LEVEL");
  if (logLevel !== undefined) out.logLevel = logLevel;
  return out;
}
