import type { PrivateKey } from "@libp2p/interface";
import type { PublicMeshError, Result } from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import type {
  CheckpointExportPolicy,
  CheckpointPushProof,
  NodeCapabilities,
  PeerTransport,
  SessionCheckpoint,
  SignedGrant,
} from "@mesh/protocol";
import type { CapabilityRecord } from "./gossip.js";

/**
 * The mesh's own Kademlia protocol id. Deliberately not `/ipfs/kad/1.0.0`:
 * a mesh node joins a mesh DHT seeded by its operator's bootstrap peers, not
 * the public IPFS Amino DHT (ADR 0008).
 */
export const KAD_DHT_PROTOCOL = "/mesh/1/kad/1.0.0";

/** How long a single bootstrap dial may take before the node gives up on it. */
export const BOOTSTRAP_DIAL_TIMEOUT_MS = 5_000;

/**
 * Budget for one request/response exchange (capabilities, checkpoint get and
 * rehydrate), dial included. Matches the HTTP transport's control-plane budget.
 */
export const CONTROL_PLANE_TIMEOUT_MS = 10_000;

/**
 * A relayed connection is "limited": the relay caps how many bytes may cross
 * it and how long it may stay open (128 KiB / 2 min by default), and libp2p
 * refuses to run a protocol over one unless that protocol opts in. Mesh
 * protocols opt in, because a peer only reachable through a relay is exactly
 * the peer this transport exists to reach — the caps are the relay operator's
 * to set, and a stream that outgrows them is reset rather than silently
 * truncated (ADR 0010).
 */
export const OVER_RELAY = { runOnLimitedConnection: true } as const;

/** Cap concurrent inbound execute streams so a flood cannot exhaust memory. */
export const MAX_INBOUND_EXECUTE_STREAMS = 32;

/** How long an accepted execute stream may run before it is cancelled. Matches the HTTP transport. */
export const DEFAULT_EXECUTION_TIMEOUT_MS = 120_000;

/** Node-wide cap on executions in flight, across every connection. Matches the HTTP transport. */
export const DEFAULT_MAX_CONCURRENT_EXECUTIONS = 32;

/** How long a stream may take to send its first request line before it is reset. */
export const DEFAULT_REQUEST_READ_TIMEOUT_MS = 10_000;

export interface Libp2pPeerTransportOptions {
  /** Multiaddr to listen on. Defaults to an ephemeral loopback TCP port. */
  listenAddress?: string;
  /**
   * Addresses to advertise instead of the bound ones, for a node whose peers
   * reach it somewhere other than where it binds — behind a port mapping, or
   * at a name rather than an address. Replaces the announced set entirely, so
   * an address here must include the port peers should dial.
   */
  announceAddresses?: readonly string[];
  /**
   * 32-byte Ed25519 seed, the same material `identity.json` holds. Per ADR
   * 0002 this makes the peer id a deterministic sibling of the node id.
   */
  seed?: Uint8Array;
  /** Pre-built libp2p key, for callers that already hold one. */
  privateKey?: PrivateKey;
  /** Path to `identity.json`; its seed is read (created if absent). */
  identityPath?: string;
  /**
   * Adds the circuit-relay v2 transport, so this node can dial (and listen on)
   * `/p2p-circuit` addresses when a direct connection is not possible.
   */
  relay?: boolean;
  /**
   * Runs the circuit-relay v2 hop service, so other nodes may reserve a slot
   * here and be reached through this node. Off by default: relaying spends
   * this node's bandwidth on someone else's traffic.
   */
  relayServer?: boolean;
  /**
   * Relays to reserve a slot on, so peers that cannot reach this node's
   * direct address can still reach it at `<relay>/p2p-circuit/p2p/<self>`.
   * Requires `relay`. A relay that refuses or is down costs this node the
   * circuit address only: listen falls back to the direct address so the
   * node still serves work.
   */
  relayPeers?: readonly string[];
  /**
   * When `relayServer` is on: max bytes a single relayed connection may
   * transfer. Upstream default is 128 KiB (`1 << 17`).
   */
  relayDataLimitBytes?: number;
  /**
   * When `relayServer` is on: max duration (ms) a relayed connection may stay
   * open. Upstream default is 2 minutes.
   */
  relayDurationLimitMs?: number;
  /**
   * When `relayServer` is on: max concurrent reservations. Upstream default is 15.
   */
  relayMaxReservations?: number;
  /**
   * Runs AutoNAT: asks peers to dial our observed addresses back, so the node
   * learns whether it is publicly reachable instead of assuming it is. Also
   * answers other peers' probes. Off by default (ADR 0007).
   */
  autoNat?: boolean;
  /**
   * Runs DCUtR: over an existing relayed connection, coordinates a
   * simultaneous dial with the peer to upgrade to a direct one. Useless
   * without a relayed connection to upgrade, so pair it with `relay`.
   */
  dcutr?: boolean;
  /**
   * Enables GossipSub for capability advertisement on topic `mesh/1/capabilities`.
   * Requires `identity` to publish signed records.
   */
  gossip?: boolean;
  /**
   * Runs Kademlia peer routing on {@link KAD_DHT_PROTOCOL}, so this node can
   * resolve a peer id it was never configured with into a dialable address.
   * Needs somewhere to start: without `bootstrapPeers` the routing table is
   * empty and every query fails. Off by default (ADR 0008).
   */
  dht?: boolean;
  /**
   * Multiaddrs dialed once after `listen()`, seeding the DHT routing table
   * with the peers they connect to. Best effort: a bootstrap peer that is
   * down does not stop the node from starting. Subject to `allowedPeers`.
   */
  bootstrapPeers?: readonly string[];
  /** Identity used to sign capability records when `gossip: true`. */
  identity?: IdentityProvider;
  /**
   * When non-empty, this node only dials and only accepts these peers. Entries
   * are peer ids (`12D3Koo…`) or multiaddrs carrying `/p2p/<peerId>`. Empty
   * (the default) keeps the connection layer open, as before.
   */
  allowedPeers?: readonly string[];
  getCapabilities?: () => NodeCapabilities | Promise<NodeCapabilities>;
  exportCheckpoint?: (
    sessionId: string,
  ) => SessionCheckpoint | null | Promise<SessionCheckpoint | null>;
  /** Guards `/mesh/1/checkpoint/get`. Open when omitted. */
  checkpointExport?: CheckpointExportPolicy;
  rehydrateCheckpoint?: (
    checkpoint: SessionCheckpoint,
    proof?: CheckpointPushProof,
    grant?: SignedGrant,
  ) => Promise<Result<void, PublicMeshError>>;
  /**
   * Max concurrent inbound `/mesh/1/execute` streams per connection.
   * Defaults to {@link MAX_INBOUND_EXECUTE_STREAMS}.
   */
  maxInboundExecuteStreams?: number;
  /** Cancels an execute stream still running after this long. Defaults to {@link DEFAULT_EXECUTION_TIMEOUT_MS}. */
  executionTimeoutMs?: number;
  /** Executions in flight across all connections. Defaults to {@link DEFAULT_MAX_CONCURRENT_EXECUTIONS}. */
  maxConcurrentExecutions?: number;
  /** Resets a stream that has not sent its request line by then. Defaults to {@link DEFAULT_REQUEST_READ_TIMEOUT_MS}. */
  requestReadTimeoutMs?: number;
  /**
   * Budget for one `request` exchange, dial included.
   * Defaults to {@link CONTROL_PLANE_TIMEOUT_MS}.
   */
  controlPlaneTimeoutMs?: number;
}

export interface Libp2pPeerTransport extends PeerTransport {
  /**
   * Dials `address` and exchanges a single JSON line over `protocol`. Backs
   * the request/response helpers below; the execute stream does not use it.
   */
  request(address: string, protocol: string, payload: unknown): Promise<unknown>;
  /**
   * Subscribes to the GossipSub capabilities topic and calls `onRecord` for
   * each verified record. Drops invalid, expired, or tampered records.
   * Only available when `gossip: true` was passed to the factory.
   * Returns an unsubscribe function.
   */
  subscribeCapabilities?: (onRecord: (record: CapabilityRecord) => void) => () => void;
  /**
   * Asks the DHT where `peerId` lives and returns one dialable multiaddr
   * (peer id encapsulated), or null when the query finds nothing. Only
   * available when `dht: true` was passed to the factory.
   */
  findPeer?: (peerId: string, options?: { signal?: AbortSignal }) => Promise<string | null>;
  /**
   * Every address this node currently listens on, direct and relayed. `listen`
   * returns only the first; a node with a relay reservation is reachable at an
   * address that is not its direct one.
   */
  multiaddrs(): string[];
}
