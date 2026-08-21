import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseAllDocuments } from "yaml";
import { z } from "zod";
import { TrustProfileSchema } from "@mesh/protocol";
import type { TrustProfile } from "@mesh/protocol";
import {
  ExecutorKindSchema,
  TransportModeSchema,
  type ExecutorKind,
  type TransportMode,
} from "./options.js";
import { MAX_PORT } from "@mesh/protocol";

const CHECKPOINT_TOKEN_FILE_ERROR =
  "checkpointToken cannot be set from config; use MESH_CHECKPOINT_TOKEN or --checkpoint-token";

const FORBIDDEN_FILE_KEYS = new Set([
  "checkpointToken",
  "insecure",
  "allowOpenRehydrate",
  "allowOpenCheckpoints",
  "allowCliAgentPublic",
]);

const PeerFileSchema = z
  .object({
    baseUrl: z.string().min(1),
    trustProfile: TrustProfileSchema,
  })
  .strict();

/** Curated allowlist — do not project StartNodeOptionsSchema (test seams). */
export const MeshNodeFileConfigSchema = z
  .object({
    host: z.string().min(1).optional(),
    port: z.union([z.number().int().min(0).max(MAX_PORT), z.string().min(1)]).optional(),
    dataDir: z.string().min(1).optional(),
    executor: ExecutorKindSchema.optional(),
    ollamaUrl: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    /** Absolute path or name of the cli-agent binary (default: acpx). */
    cliAgentBinary: z.string().min(1).optional(),
    /** Agent name for the cli-agent executor: claude, codex, or cursor. */
    cliAgentAgent: z.string().min(1).optional(),
    cliAgentWorkspaceRoot: z.string().min(1).optional(),
    cliAgentAllowedEnv: z.array(z.string().min(1)).optional(),
    cliAgentTimeoutSeconds: z.union([z.number().int().min(0), z.string().min(1)]).optional(),
    peers: z.array(PeerFileSchema).optional(),
    transport: TransportModeSchema.optional(),
    libp2pPort: z.union([z.number().int().min(0).max(MAX_PORT), z.string().min(1)]).optional(),
    announceAddresses: z.array(z.string().min(1)).optional(),
    relay: z.boolean().optional(),
    relayServer: z.boolean().optional(),
    relayPeers: z.array(z.string().min(1)).optional(),
    relayDataLimitBytes: z.union([z.number().int().positive(), z.string().min(1)]).optional(),
    relayDurationLimitMs: z.union([z.number().int().positive(), z.string().min(1)]).optional(),
    relayMaxReservations: z.union([z.number().int().positive(), z.string().min(1)]).optional(),
    autoNat: z.boolean().optional(),
    dcutr: z.boolean().optional(),
    gossip: z.boolean().optional(),
    dht: z.boolean().optional(),
    bootstrapPeers: z.array(z.string().min(1)).optional(),
    allowedPeers: z.array(z.string().min(1)).optional(),
    allowedIssuers: z.array(z.string().min(1)).optional(),
    requireAllowedIssuers: z.boolean().optional(),
    tlsCert: z.string().min(1).optional(),
    tlsKey: z.string().min(1).optional(),
    mdns: z.boolean().optional(),
    mdnsHost: z.string().min(1).optional(),
    mdnsPeers: z.boolean().optional(),
    mdnsPeersTimeoutMs: z.number().int().positive().optional(),
    nostrRelays: z.array(z.string().min(1)).optional(),
    nostr: z.boolean().optional(),
    nostrPeers: z.boolean().optional(),
    nostrPeersTimeoutMs: z.number().int().positive().optional(),
    logDir: z.string().min(1).optional(),
    logName: z.string().min(1).optional(),
    logLevel: z.enum(["error", "warn", "info", "debug"]).optional(),
  })
  .strict();

export type MeshNodeFileConfig = z.infer<typeof MeshNodeFileConfigSchema>;

export interface NodePeerRef {
  baseUrl: string;
  trustProfile: TrustProfile;
}

/** Durable + flag-sourced fields the start action consumes after merge. */
export interface MergedNodeConfig {
  host: string;
  port: string;
  dataDir: string;
  executor: ExecutorKind;
  ollamaUrl: string;
  model: string;
  cliAgentBinary?: string;
  cliAgentAgent?: string;
  cliAgentWorkspaceRoot?: string;
  cliAgentAllowedEnv?: string[];
  cliAgentTimeoutSeconds?: string;
  allowCliAgentPublic: boolean;
  peers: NodePeerRef[];
  transport: TransportMode;
  libp2pPort: string;
  announceAddresses: string[];
  relay: boolean;
  relayServer: boolean;
  relayPeers: string[];
  relayDataLimitBytes?: string;
  relayDurationLimitMs?: string;
  relayMaxReservations?: string;
  autoNat: boolean;
  dcutr: boolean;
  gossip: boolean;
  dht: boolean;
  bootstrapPeers: string[];
  allowedPeers: string[];
  allowedIssuers: string[];
  requireAllowedIssuers: boolean;
  insecure: boolean;
  allowOpenRehydrate: boolean;
  allowOpenCheckpoints: boolean;
  checkpointToken?: string;
  tlsCert?: string;
  tlsKey?: string;
  mdns: boolean;
  mdnsHost?: string;
  mdnsPeers: boolean;
  mdnsPeersTimeoutMs: number;
  nostrRelays: string[];
  nostr: boolean;
  nostrPeers: boolean;
  nostrPeersTimeoutMs: number;
  logDir?: string;
  logName?: string;
  logLevel?: string;
}

export type NodeConfigOverlay = Partial<MergedNodeConfig>;

export const NODE_BUILTINS: MergedNodeConfig = {
  host: "127.0.0.1",
  port: "8787",
  dataDir: "./.mesh-data",
  executor: "fake",
  ollamaUrl: "http://127.0.0.1:11434",
  model: "llama3.2",
  allowCliAgentPublic: false,
  peers: [],
  transport: "http",
  libp2pPort: "0",
  announceAddresses: [],
  relay: false,
  relayServer: false,
  relayPeers: [],
  autoNat: false,
  dcutr: false,
  gossip: false,
  dht: false,
  bootstrapPeers: [],
  allowedPeers: [],
  allowedIssuers: [],
  requireAllowedIssuers: false,
  insecure: false,
  allowOpenRehydrate: false,
  allowOpenCheckpoints: false,
  mdns: false,
  mdnsPeers: false,
  mdnsPeersTimeoutMs: 1500,
  nostrRelays: [],
  nostr: false,
  nostrPeers: false,
  nostrPeersTimeoutMs: 3000,
};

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
  const allowedIssuers = isPresent(env, "MESH_ALLOWED_ISSUERS");
  if (allowedIssuers !== undefined) out.allowedIssuers = splitList(allowedIssuers);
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

function assertNoForbiddenKeys(raw: Record<string, unknown>): void {
  if ("checkpointToken" in raw) {
    throw new Error(CHECKPOINT_TOKEN_FILE_ERROR);
  }
  for (const key of FORBIDDEN_FILE_KEYS) {
    if (key in raw && key !== "checkpointToken") {
      throw new Error(`${key} cannot be set from config; pass the matching CLI flag`);
    }
  }
}

export function parseMeshNodeYaml(text: string): MeshNodeFileConfig {
  const docs = parseAllDocuments(text, { logLevel: "error", prettyErrors: false });
  if (docs.length > 1) {
    throw new Error("config file must contain a single YAML document");
  }
  const doc = docs[0];
  if (doc === undefined) {
    throw new Error("config file is empty");
  }
  const issues = [...doc.errors, ...doc.warnings];
  if (issues.length > 0) {
    throw new Error(issues.map((issue) => issue.message).join("; "));
  }
  const raw = doc.toJSON() as unknown;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      raw === null || raw === undefined
        ? "config file is empty"
        : "config file must be a YAML mapping",
    );
  }
  assertNoForbiddenKeys(raw as Record<string, unknown>);
  return MeshNodeFileConfigSchema.parse(raw);
}

/**
 * File keys the merged config carries as strings while the file schema also
 * accepts a number (`port: 8787` and `port: "8787"` are both valid YAML).
 *
 * One list decides both which keys skip the plain copy and which get
 * stringified. Splitting it in two lets a dual-typed key be added to the schema
 * and missed in one half, putting a raw number where the rest of the code
 * expects a string — and the copy below writes through an unchecked cast, so
 * nothing would catch it. `file-config-coercion.test.ts` guards the set.
 *
 * `mdnsPeersTimeoutMs` and `nostrPeersTimeoutMs` are absent on purpose: they
 * are plain numbers in both the file and the merged config.
 */
const STRINGIFIED_FILE_KEYS: ReadonlySet<string> = new Set([
  "port",
  "libp2pPort",
  "cliAgentTimeoutSeconds",
  "relayDataLimitBytes",
  "relayDurationLimitMs",
  "relayMaxReservations",
]);

/** Exposed so a test can prove the set matches what the schema accepts. */
export const STRINGIFIED_NODE_FILE_KEYS: readonly string[] = [
  ...STRINGIFIED_FILE_KEYS,
].sort();

function fileToOverlay(file: MeshNodeFileConfig): NodeConfigOverlay {
  const out: NodeConfigOverlay = {};
  for (const [key, value] of Object.entries(file)) {
    if (value === undefined || key === "peers") continue;
    (out as Record<string, unknown>)[key] = STRINGIFIED_FILE_KEYS.has(key)
      ? String(value)
      : value;
  }
  // Rebuilt rather than copied: the overlay carries only the two fields the
  // rest of the code reads, not whatever else the file's peer entry held.
  if (file.peers !== undefined) {
    out.peers = file.peers.map((peer) => ({
      baseUrl: peer.baseUrl,
      trustProfile: peer.trustProfile,
    }));
  }
  return out;
}

export interface LoadMeshNodeFileConfigResult {
  path: string | undefined;
  value: MeshNodeFileConfig;
}

export async function loadMeshNodeFileConfig(options: {
  cwd?: string;
  configPath?: string;
}): Promise<LoadMeshNodeFileConfigResult> {
  const cwd = options.cwd ?? process.cwd();
  if (options.configPath !== undefined) {
    const resolved = path.resolve(cwd, options.configPath);
    let text: string;
    try {
      text = await readFile(resolved, "utf8");
    } catch {
      throw new Error(`config file not found: ${resolved}`);
    }
    return { path: resolved, value: parseMeshNodeYaml(text) };
  }

  for (const name of ["mesh-node.yaml", "mesh-node.yml"] as const) {
    const candidate = path.join(cwd, name);
    try {
      const text = await readFile(candidate, "utf8");
      return { path: candidate, value: parseMeshNodeYaml(text) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return { path: undefined, value: {} };
}

export function mergeNodeConfig(layers: {
  builtIns: MergedNodeConfig;
  fromFile: MeshNodeFileConfig;
  fromEnvPresent: NodeConfigOverlay;
  fromCli: NodeConfigOverlay;
}): MergedNodeConfig {
  const fileOverlay = fileToOverlay(layers.fromFile);
  const cliPeers = layers.fromCli.peers;
  const { peers: _filePeers, ...fileWithoutPeers } = fileOverlay;
  const { peers: _cliPeers, ...cliWithoutPeers } = layers.fromCli;

  const merged: MergedNodeConfig = {
    ...layers.builtIns,
    ...fileWithoutPeers,
    ...layers.fromEnvPresent,
    ...cliWithoutPeers,
    peers: layers.builtIns.peers,
  };

  if (cliPeers !== undefined) {
    merged.peers = cliPeers;
  } else if (fileOverlay.peers !== undefined) {
    merged.peers = fileOverlay.peers;
  }

  return merged;
}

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
  if (
    out.executor !== undefined &&
    out.executor !== "fake" &&
    out.executor !== "ollama" &&
    out.executor !== "cli-agent"
  ) {
    delete out.executor;
  }
  return out;
}
