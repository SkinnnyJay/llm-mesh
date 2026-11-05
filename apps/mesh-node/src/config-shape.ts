/**
 * The shape every config layer agrees on: the curated YAML allowlist, the
 * merged record the start action consumes, and the built-in defaults that sit
 * underneath all three sources.
 */
import {
  DEFAULT_MAX_CONCURRENT_PER_SENDER,
  DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER,
} from "@mesh/node-core";
import {
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_MAX_CONNECTIONS_PER_ADDRESS,
} from "@mesh/transport-http";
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

export const CHECKPOINT_TOKEN_FILE_ERROR =
  "checkpointToken cannot be set from config; use MESH_CHECKPOINT_TOKEN or --checkpoint-token";

export const FORBIDDEN_FILE_KEYS = new Set([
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
    executor: z.union([ExecutorKindSchema, z.array(ExecutorKindSchema).min(1)]).optional(),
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
    /** Public keys, so unlike checkpointToken these belong in a config file. */
    trustedGrantRoots: z.array(z.string().min(1)).optional(),
    deniedSenders: z.array(z.string().min(1)).optional(),
    trustedProxies: z.array(z.string().min(1)).optional(),
    maxConcurrentPerSender: z.union([z.number().int().min(0), z.string().min(1)]).optional(),
    maxRequestsPerMinutePerSender: z.union([z.number().int().min(0), z.string().min(1)]).optional(),
    maxConnectionsPerAddress: z.union([z.number().int().min(0), z.string().min(1)]).optional(),
    maxConnections: z.union([z.number().int().min(0), z.string().min(1)]).optional(),
    requireCheckpointProof: z.boolean().optional(),
    grant: z.string().min(1).optional(),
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
    nostrAnnouncers: z.array(z.string().min(1)).optional(),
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
  executor: ExecutorKind | ExecutorKind[];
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
  trustedGrantRoots: string[];
  deniedSenders: string[];
  trustedProxies: string[];
  maxConcurrentPerSender: number | string;
  maxRequestsPerMinutePerSender: number | string;
  maxConnectionsPerAddress: number | string;
  maxConnections: number | string;
  requireCheckpointProof: boolean;
  grant?: string;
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
  nostrAnnouncers: string[];
  logDir?: string;
  logName?: string;
  logLevel?: string;
}

export type NodeConfigOverlay = Partial<MergedNodeConfig>;

export const NODE_BUILTINS: MergedNodeConfig = {
  host: "127.0.0.1",
  port: "8787",
  dataDir: "./.mesh-data",
  executor: ["fake"],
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
  trustedGrantRoots: [],
  deniedSenders: [],
  trustedProxies: [],
  maxConcurrentPerSender: DEFAULT_MAX_CONCURRENT_PER_SENDER,
  maxRequestsPerMinutePerSender: DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER,
  maxConnectionsPerAddress: DEFAULT_MAX_CONNECTIONS_PER_ADDRESS,
  maxConnections: DEFAULT_MAX_CONNECTIONS,
  requireCheckpointProof: false,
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
  nostrAnnouncers: [],
};
