/** The `mesh-node start` option schema, and the two guards that read it. */

/** Executors a node can be started with. */
export const EXECUTOR_KINDS = ["fake", "ollama", "cli-agent"] as const;
export const ExecutorKindSchema = z.enum(EXECUTOR_KINDS);
export type ExecutorKind = (typeof EXECUTOR_KINDS)[number];

/** Which transports a node binds. */
export const TRANSPORT_MODES = ["http", "libp2p", "both"] as const;
export const TransportModeSchema = z.enum(TRANSPORT_MODES);
export type TransportMode = (typeof TRANSPORT_MODES)[number];
import {
  DEFAULT_MAX_CONCURRENT_PER_SENDER,
  DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER,
} from "@mesh/node-core";
import {
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_MAX_CONNECTIONS_PER_ADDRESS,
} from "@mesh/transport-http";
import { z } from "zod";
import type { ConfigEntry } from "@mesh/admin-http";
import type { PriceTable, RetentionPolicy } from "@mesh/metrics";
import type { MeshLogger } from "@mesh/logging";
import type { CheckpointExportPolicy } from "@mesh/protocol";
import { isDialableAddress, isLoopback } from "./addresses.js";
import type { BrowsePeers } from "./discovery.js";
import { DEFAULT_TRUST_PROFILE, TrustProfileSchema } from "@mesh/protocol";
import { MAX_PORT } from "@mesh/protocol";

export const PeerOptionSchema = z
  .object({
    baseUrl: z
      .string()
      .refine(isDialableAddress, "peer must be an http url or a libp2p multiaddr"),
    trustProfile: TrustProfileSchema.default(DEFAULT_TRUST_PROFILE),
  })
  .strict();

export const StartNodeOptionsSchema = z
  .object({
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(0).max(MAX_PORT).default(8787),
  insecure: z.boolean().default(false),
  dataDir: z.string().min(1),
  /**
   * Executor kinds this node runs (ADR 0019). One name is the ordinary case;
   * several make a node that offers a choice, and a request names which it
   * wants. Normalised to a list so the rest of startup has one shape.
   */
  executor: z
    .union([ExecutorKindSchema, z.array(ExecutorKindSchema).min(1)])
    .default("fake")
    .transform((value) => (Array.isArray(value) ? value : [value])),
  ollamaUrl: z.url().default("http://127.0.0.1:11434"),
  // Defaults here are frozen at import time, which is before the CLI reads
  // `.env`; MESH_* resolution belongs in `nodeEnvDefaults`.
  model: z.string().min(1).default("llama3.2"),
  peers: z.array(PeerOptionSchema).default([]),
    /**
     * Which listeners to bind. `http` keeps the CLI-facing SSE server only,
     * `libp2p` binds a tcp+noise multiaddr only, `both` binds each.
     */
    transport: z.enum(["http", "libp2p", "both"]).default("http"),
    /** TCP port for the libp2p listener. 0 (the default) picks a free one. */
    libp2pPort: z.number().int().min(0).max(MAX_PORT).default(0),
    /**
     * Addresses to advertise to peers instead of the bound ones: what a node
     * behind a port mapping, or one that peers reach by name, is dialable at.
     * Must carry the port, so it goes with a fixed `libp2pPort`.
     */
    announceAddresses: z.array(z.string().min(1)).default([]),
    /** Dial peers through circuit-relay v2 relays when direct dials fail. */
    relay: z.boolean().default(false),
    /** Relay other nodes' traffic through this one (spends our bandwidth). */
    relayServer: z.boolean().default(false),
    /**
     * Relays to reserve a slot on, so peers who cannot reach this node's
     * direct address reach it at `<relay>/p2p-circuit/p2p/<self>`. Needs
     * `relay`, because the reservation rides the circuit transport.
     */
    relayPeers: z.array(z.string().min(1)).default([]),
    /** Max bytes per relayed connection when this node is a relay server. */
    relayDataLimitBytes: z.number().int().positive().optional(),
    /** Max duration (ms) per relayed connection when this node is a relay server. */
    relayDurationLimitMs: z.number().int().positive().optional(),
    /** Max concurrent relay reservations when this node is a relay server. */
    relayMaxReservations: z.number().int().positive().optional(),
    /** Learn our own reachability by having peers dial us back (AutoNAT). */
    autoNat: z.boolean().default(false),
    /** Upgrade a relayed connection to a direct one by hole punching (DCUtR). */
    dcutr: z.boolean().default(false),
    /**
     * Run Kademlia peer routing, so this node can resolve a peer id it was
     * never configured with. Needs bootstrap peers to start from (ADR 0008).
     */
    dht: z.boolean().default(false),
    /**
     * Multiaddrs dialed after binding to seed the DHT routing table. Falls
     * back to the libp2p peers already configured, so an operator who already
     * passed `--peer /ip4/...` does not have to repeat the address.
     */
    bootstrapPeers: z.array(z.string().min(1)).default([]),
    /**
     * When true, advertises this node via mDNS after binding.
     * Static --peer URLs remain sufficient; mDNS is supplemental.
     */
    mdns: z.boolean().default(false),
    /** LAN interface IP to advertise via mDNS. Defaults to the listen host. */
    mdnsHost: z.string().optional(),
    /** Path to a TLS certificate file (PEM). Required together with tlsKeyPath. */
    tlsCertPath: z.string().optional(),
    /** Path to a TLS private key file (PEM). Required together with tlsCertPath. */
    tlsKeyPath: z.string().optional(),
    /**
     * When true, browses mDNS once after binding and adds what it finds to the
     * peer list as public peers. Static --peer entries keep their position, so
     * discovery only ever widens the candidate set for normal work.
     */
    mdnsPeers: z.boolean().default(false),
    /** How long the post-bind mDNS browse listens before giving up. */
    mdnsPeersTimeoutMs: z.number().int().positive().default(1500),
    /**
     * Nostr relays to announce on and read from. There is no default set:
     * a relay this project chose for you would be a central service the mesh
     * depends on (invariant 1, ADR 0009).
     */
    nostrRelays: z.array(z.string().min(1)).default([]),
    /** Publish a signed announcement to `nostrRelays` after binding. */
    nostr: z.boolean().default(false),
    /**
     * Read `nostrRelays` once after binding and add verified announcements to
     * the peer list as public peers. Static --peer entries keep their position.
     */
    nostrPeers: z.boolean().default(false),
    /** How long the post-bind relay read waits before giving up. */
    nostrPeersTimeoutMs: z.number().int().positive().default(3000),
    /**
     * Node ids whose relay announcements `nostrPeers` accepts. Empty accepts
     * anyone, up to the discovery budget (ADR 0022).
     */
    nostrAnnouncers: z.array(z.string().min(1)).default([]),
    /**
     * Publish/subscribe signed capability records over GossipSub (libp2p only).
     * Requires --transport libp2p or both.
     */
    gossip: z.boolean().default(false),
    /**
     * When non-empty, the libp2p listener only dials and only accepts these
     * peers (peer ids, or multiaddrs carrying `/p2p/<peerId>`). Requires
     * --transport libp2p or both. See ADR 0005.
     */
    allowedPeers: z.array(z.string().min(1)).default([]),
  /**
   * When non-empty, only these node ids may hand this node a checkpoint
   * (defense-in-depth for rehydrate).
   */
  allowedCheckpointIssuers: z.array(z.string().min(1)).default([]),
  /**
   * Refuse to start with an open rehydrate door. Off by default so a first
   * run and the local demo work without ceremony; deployments that expose a
   * node beyond loopback should turn it on.
   */
  requireAllowedIssuers: z.boolean().default(false),
  /**
   * Keep taking session state from any signer while bound beyond loopback.
   * The dangerous choice, so it has to be made out loud.
   */
  allowOpenRehydrate: z.boolean().default(false),
  /**
   * Escape hatch: allow non-local senders to use the cli-agent
   * (tool-executing) executor. Must be set explicitly by the operator.
   * The node also refuses to start on a non-loopback bind without this flag,
   * so the default is safe for any bind address.
   */
  allowCliAgentPublic: z.boolean().default(false),
  /**
   * Fleet roots this node trusts, as 64-hex Ed25519 public keys (ADR 0014).
   * Empty means grants are ignored and admission behaves exactly as before;
   * non-empty means every sender but this node must present one.
   */
  trustedGrantRoots: z.array(z.string().min(1)).default([]),
  /**
   * Node ids refused outright, ahead of any credential (invariant 3). With
   * expiry as the only fleet-wide revocation, this is the immediate cutoff.
   */
  deniedSenders: z.array(z.string().min(1)).default([]),
  /**
   * Addresses or CIDR ranges exempt from the per-client connection cap. A
   * reverse proxy belongs here: its pooled sockets carry many clients'
   * requests (ADR 0025). Loopback is not exempt unless named, because a
   * same-host tunnel makes every internet client look like loopback.
   */
  trustedProxies: z.array(z.string().min(1)).default([]),
  /**
   * How many requests one sender may have in flight here. The transport cap is
   * per node, so without this one principal can hold every slot. 0 disables.
   */
  maxConcurrentPerSender: z.number().int().min(0).default(DEFAULT_MAX_CONCURRENT_PER_SENDER),
  /** Requests one sender may make per minute. 0 disables the bound. */
  maxRequestsPerMinutePerSender: z
    .number()
    .int()
    .min(0)
    .default(DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_SENDER),
  /**
   * Sockets one address may hold open, counting an IPv6 /64 as one address.
   * The request timeout bounds how long a stalled socket lives; this bounds
   * how many one client can stall at once. 0 disables.
   */
  maxConnectionsPerAddress: z
    .number()
    .int()
    .min(0)
    .default(DEFAULT_MAX_CONNECTIONS_PER_ADDRESS),
  /** Sockets the node may hold open in total. 0 disables. */
  maxConnections: z.number().int().min(0).default(DEFAULT_MAX_CONNECTIONS),
  /**
   * Refuse a checkpoint push that does not prove who is delivering it
   * (ADR 0017). Off by default so a mixed-version fleet keeps working.
   */
  requireCheckpointProof: z.boolean().default(false),
  /** Path to this node's own grant, presented when it pushes a checkpoint. */
  grant: z.string().min(1).optional(),
  /** Binary to spawn for the cli-agent executor. Defaults to "acpx" on PATH. */
  cliAgentBinary: z.string().min(1).default("acpx"),
  /**
   * Agent name for ACPX: `claude`, `codex`, or `cursor`
   * (`cursor-agent` is accepted as an alias for `cursor`).
   */
  cliAgentAgent: z.string().min(1).default("claude"),
  /**
   * Working directory for the cli-agent subprocess. Immovable from config.
   * Defaults to `dataDir` so the agent's workspace stays beside node state.
   */
  cliAgentWorkspaceRoot: z.string().min(1).optional(),
  /**
   * Extra env var names to forward into the cli-agent subprocess
   * (in addition to PATH/HOME/TMP* and per-agent auth defaults).
   */
  cliAgentAllowedEnv: z.array(z.string().min(1)).default([]),
  /**
   * ACPX `--timeout` seconds for the cli-agent subprocess (0 = omit flag).
   * Default 120 — Cursor cold starts often exceed 60s.
   */
  cliAgentTimeoutSeconds: z.number().int().min(0).default(120),
  /**
   * Shared secret a caller must present to pull a session checkpoint off
   * this node, and the one this node presents to its peers.
   */
  checkpointToken: z.string().min(1).optional(),
  /**
   * Serve checkpoints to anyone while bound beyond loopback. The dev escape
   * hatch for a token-less LAN demo.
   */
  allowOpenCheckpoints: z.boolean().default(false),
  /** Content-free operational log; defaults to a sink that discards output. */
  logger: z
    .custom<MeshLogger>((value) => typeof value === "object" && value !== null)
    .optional(),
  /** What the admin console calls this node. Defaults to its node id. */
  agentName: z.string().min(1).max(64).optional(),
  /** The release this node runs, for the admin console's health panel. */
  version: z.string().min(1).default("dev"),
  /** How long metrics are kept, and in what chunks (`MESH_ADMIN_*_DAYS`). */
  retention: z
    .custom<RetentionPolicy>((value) => typeof value === "object" && value !== null)
    .optional(),
  /** Prices to estimate cost with for a model that reports none. Read per request. */
  prices: z.custom<() => PriceTable>((value) => typeof value === "function").optional(),
  /** Where each setting came from, for the console's effective-config view. */
  configReport: z.custom<ConfigEntry[]>((value) => Array.isArray(value)).optional(),
  /** Test seam: replaces the real multicast browse. */
  browsePeers: z
    .custom<BrowsePeers>((value) => typeof value === "function")
    .optional(),
  /** Test seam: replaces the real relay read. */
  browseNostrPeers: z
      .custom<BrowsePeers>((value) => typeof value === "function")
      .optional(),
  })
  .strict();

/**
 * A checkpoint is the session transcript, so the export route follows the
 * reach of the node: open when nothing but this machine can reach it,
 * secret-gated when a token is set, and shut on a reachable node that named
 * neither.
 *
 * `reachable` is deliberately not the bind host — see reachesBeyondLoopback.
 */
export function resolveCheckpointExport(
  reachable: boolean,
  token: string | undefined,
  allowOpen: boolean,
): CheckpointExportPolicy {
  if (token !== undefined) return { mode: "token", token };
  return !reachable || allowOpen ? { mode: "open" } : { mode: "closed" };
}

export function assertBindAllowed(host: string, insecure: boolean, hasTls: boolean): void {
  if (isLoopback(host)) return;
  if (!insecure && !hasTls) {
    throw new Error(
      "refusing non-loopback cleartext bind; pass --insecure, use --tls-cert+--tls-key, or bind to 127.0.0.1",
    );
  }
}

export type StartNodeOptions = z.input<typeof StartNodeOptionsSchema>;
