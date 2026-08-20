import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { autoNAT } from "@libp2p/autonat";
import { circuitRelayServer, circuitRelayTransport } from "@libp2p/circuit-relay-v2";
import { generateKeyPairFromSeed } from "@libp2p/crypto/keys";
import { dcutr } from "@libp2p/dcutr";
import { gossipsub } from "@libp2p/gossipsub";
import { identify } from "@libp2p/identify";
import type { ConnectionGater, Libp2p, PeerId, PrivateKey, Stream } from "@libp2p/interface";
import { kadDHT, passthroughMapper } from "@libp2p/kad-dht";
import { peerIdFromPrivateKey, peerIdFromString } from "@libp2p/peer-id";
import { ping } from "@libp2p/ping";
import { tcp } from "@libp2p/tcp";
import {
  err,
  MeshErrorCode,
  ok,
  publicError,
  type PublicMeshError,
  type Result,
} from "@mesh/domain";
import type { IdentityProvider } from "@mesh/identity";
import { loadOrCreateIdentitySeed } from "@mesh/identity";
import { decideCheckpointExport } from "@mesh/protocol";
import type {
  CheckpointExportPolicy,
  Envelope,
  ExecutionEvent,
  IncomingExecuteHandler,
  NodeCapabilities,
  PeerConnection,
  PeerTransport,
  SessionCheckpoint,
} from "@mesh/protocol";
import { multiaddr, type Multiaddr } from "@multiformats/multiaddr";
import { createLibp2p, type ServiceFactoryMap } from "libp2p";
import {
  encodeCapabilityRecord,
  GOSSIP_CAPABILITIES_TOPIC,
  signCapabilityRecord,
  subscribeCapabilityRecords,
  type CapabilityRecord,
} from "./gossip.js";
import {
  CapabilitiesResponseSchema,
  CAPABILITIES_PROTOCOL,
  CheckpointGetRequestSchema,
  CheckpointGetResponseSchema,
  CheckpointRehydrateRequestSchema,
  CheckpointRehydrateResponseSchema,
  CHECKPOINT_GET_PROTOCOL,
  CHECKPOINT_REHYDRATE_PROTOCOL,
  encodeLine,
  ExecuteRequestSchema,
  ExecuteResponseSchema,
  EXECUTE_PROTOCOL,
  readLines,
} from "./wire.js";

export {
  CAPABILITIES_PROTOCOL,
  CHECKPOINT_GET_PROTOCOL,
  CHECKPOINT_REHYDRATE_PROTOCOL,
  EXECUTE_PROTOCOL,
} from "./wire.js";
export {
  CapabilityRecordSchema,
  GOSSIP_CAPABILITIES_TOPIC,
  signCapabilityRecord,
  verifyCapabilityRecord,
  type CapabilityRecord,
  type SignableCapabilityRecord,
} from "./gossip.js";

/**
 * The mesh's own Kademlia protocol id. Deliberately not `/ipfs/kad/1.0.0`:
 * a mesh node joins a mesh DHT seeded by its operator's bootstrap peers, not
 * the public IPFS Amino DHT (ADR 0008).
 */
export const KAD_DHT_PROTOCOL = "/mesh/1/kad/1.0.0";

/** How long a single bootstrap dial may take before the node gives up on it. */
const BOOTSTRAP_DIAL_TIMEOUT_MS = 5_000;

/**
 * A relayed connection is "limited": the relay caps how many bytes may cross
 * it and how long it may stay open (128 KiB / 2 min by default), and libp2p
 * refuses to run a protocol over one unless that protocol opts in. Mesh
 * protocols opt in, because a peer only reachable through a relay is exactly
 * the peer this transport exists to reach — the caps are the relay operator's
 * to set, and a stream that outgrows them is reset rather than silently
 * truncated (ADR 0010).
 */
const OVER_RELAY = { runOnLimitedConnection: true } as const;

/** Cap concurrent inbound execute streams so a flood cannot exhaust memory. */
export const MAX_INBOUND_EXECUTE_STREAMS = 32;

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
  ) => Promise<Result<void, PublicMeshError>>;
  /**
   * Max concurrent inbound `/mesh/1/execute` streams per connection.
   * Defaults to {@link MAX_INBOUND_EXECUTE_STREAMS}.
   */
  maxInboundExecuteStreams?: number;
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

/** The libp2p host key derived from a mesh identity seed (ADR 0002). */
export async function createLibp2pPrivateKeyFromSeed(
  seed: Uint8Array,
): Promise<PrivateKey> {
  if (seed.length !== 32) {
    throw new Error("Ed25519 seeds must be 32 bytes");
  }
  return generateKeyPairFromSeed("Ed25519", seed);
}

/** The peer id a node with this seed advertises, e.g. `12D3Koo…`. */
export async function peerIdFromSeed(seed: Uint8Array): Promise<string> {
  const privateKey = await createLibp2pPrivateKeyFromSeed(seed);
  return peerIdFromPrivateKey(privateKey).toString();
}

/** The peer id an allowlist entry names, whether written as an id or a multiaddr. */
export function allowedPeerId(entry: string): string {
  const trimmed = entry.trim();
  try {
    const candidate = trimmed.startsWith("/")
      ? multiaddr(trimmed)
          .getComponents()
          .find((component) => component.name === "p2p")?.value
      : trimmed;
    if (candidate !== undefined) {
      return peerIdFromString(candidate).toString();
    }
  } catch {
    // Shared error below; the entry is unusable either way.
  }
  throw new Error(
    `mesh libp2p transport: allowed peer "${entry}" is neither a peer id nor a multiaddr carrying /p2p/<peerId>`,
  );
}

/**
 * Refuses connections in both directions with peers outside `allowed`. The
 * allowlist is a local reachability decision, not an authorization boundary:
 * envelope signatures and admission remain the authority (ADR 0005).
 */
function allowlistGater(allowed: ReadonlySet<string>): ConnectionGater {
  const deny = (peerId: PeerId): boolean => !allowed.has(peerId.toString());
  return {
    denyDialPeer: deny,
    // A dial without /p2p/ and every inbound connection only names its peer
    // once the Noise handshake is done, so the gate is checked there too.
    denyOutboundEncryptedConnection: deny,
    denyInboundEncryptedConnection: deny,
  };
}

function isLoopbackAddress(address: Multiaddr): boolean {
  const host = address
    .getComponents()
    .find((component) => component.name === "ip4" || component.name === "ip6")?.value;
  return host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
}

function isCircuitAddress(address: Multiaddr): boolean {
  return address.getComponents().some((component) => component.name === "p2p-circuit");
}

function isPeerIdOnlyAddress(address: Multiaddr): boolean {
  const components = address.getComponents();
  return components.length === 1 && components[0]?.name === "p2p";
}

/**
 * Rank addresses a stranger might dial. Direct non-loopback first (a node
 * that reserved a relay still keeps its LAN/public address — see
 * `relayPeers`), then circuit, then loopback last. Loopback first is how a
 * DHT "find" looked successful and still failed across a host boundary
 * (ADR 0010); circuit-before-direct would burn the relay on every dial even
 * when a routable address exists.
 */
export function pickDialAddress(
  addresses: readonly Multiaddr[],
  peerId: string,
): Multiaddr | null {
  if (addresses.length === 0) return null;
  const withPeer = addresses.map((address) => {
    const last = address.getComponents().at(-1);
    if (last?.name === "p2p" && last.value === peerId) return address;
    // Already ends at a different peer id — do not stack another /p2p/.
    if (last?.name === "p2p") return address;
    return address.encapsulate(`/p2p/${peerId}`);
  });
  return (
    withPeer.find((address) => !isLoopbackAddress(address) && !isCircuitAddress(address)) ??
    withPeer.find(isCircuitAddress) ??
    withPeer[0] ??
    null
  );
}

/** Minimal pubsub surface we use from gossipsub's service instance. */
interface PubSubHandle {
  publish(topic: string, data: Uint8Array): Promise<unknown>;
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  addEventListener(event: string, listener: (event: CustomEvent) => void): void;
  removeEventListener(event: string, listener: (event: CustomEvent) => void): void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getPubSub(libp2p: Libp2p): PubSubHandle | null {
  const service = libp2p.services.pubsub;
  return isPubSubHandle(service) ? service : null;
}

function isPubSubHandle(service: unknown): service is PubSubHandle {
  if (typeof service !== "object" || service === null) return false;
  const candidate = service as Record<string, unknown>;
  return (
    typeof candidate.publish === "function" &&
    typeof candidate.subscribe === "function" &&
    typeof candidate.unsubscribe === "function" &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function"
  );
}

async function publishLocalCapabilities(
  libp2p: Libp2p,
  options: Libp2pPeerTransportOptions,
): Promise<void> {
  if (options.identity === undefined || options.getCapabilities === undefined) return;
  const pubsub = getPubSub(libp2p);
  if (pubsub === null) return;

  const caps = await options.getCapabilities();
  const peerId = libp2p.peerId.toString();
  const now = Date.now();
  const record = await signCapabilityRecord(
    {
      protocol: "mesh/1",
      nodeId: caps.nodeId,
      peerId,
      executors: caps.executors,
      trustProfile: caps.trustProfile,
      issuedAtMs: now,
      expiresAtMs: now + 300_000,
      publicKeyHex: Buffer.from(await options.identity.getPublicKey()).toString("hex"),
    },
    options.identity,
  );
  await pubsub.publish(GOSSIP_CAPABILITIES_TOPIC, encodeCapabilityRecord(record));
}

/**
 * A second {@link PeerTransport} implementation, proving the port is not
 * HTTP-shaped. `baseUrl` is a dialable multiaddr including the peer id, e.g.
 * `/ip4/127.0.0.1/tcp/54321/p2p/12D3Koo...`.
 */
export function createLibp2pPeerTransport(
  options: Libp2pPeerTransportOptions = {},
): Libp2pPeerTransport {
  const listenAddress = options.listenAddress ?? "/ip4/127.0.0.1/tcp/0";
  const allowedPeers = new Set((options.allowedPeers ?? []).map(allowedPeerId));
  let node: Libp2p | null = null;
  /**
   * The in-flight creation, memoised. `ensureNode` awaits before assigning
   * `node`, so without this two concurrent first calls each build a host: one
   * assignment wins and the other host is orphaned on the wire, sharing the
   * peer id and surviving close().
   */
  let starting: Promise<Libp2p> | null = null;
  /**
   * Distinguishes "shut down" from "not started yet", which `node === null`
   * alone cannot. A dial arriving after close() must fail, not build a second
   * host with no protocol handlers that nobody will ever stop.
   */
  let closed = false;

  async function resolvePrivateKey(): Promise<PrivateKey | undefined> {
    if (options.privateKey !== undefined) {
      return options.privateKey;
    }
    if (options.seed !== undefined) {
      return createLibp2pPrivateKeyFromSeed(options.seed);
    }
    if (options.identityPath !== undefined) {
      return createLibp2pPrivateKeyFromSeed(
        await loadOrCreateIdentitySeed(options.identityPath),
      );
    }
    return undefined;
  }

  async function ensureNode(listen: string[]): Promise<Libp2p> {
    if (closed) {
      throw new Error("libp2p transport: closed");
    }
    if (node !== null) return node;
    if (starting !== null) return starting;

    starting = (async () => {
      const privateKey = await resolvePrivateKey();
      // AutoNAT and DCUtR both work off the addresses identify observes.
      const needsIdentify =
        options.relay === true ||
        options.gossip === true ||
        options.autoNat === true ||
        options.dcutr === true ||
        options.dht === true;
      // libp2p service factories express inter-service dependencies through a
      // single generic map. This configuration is deliberately conditional
      // (for example DHT adds both ping and identify), which its type cannot
      // model without making every optional service mandatory. Keep that
      // external boundary explicit; individual values remain library factories.
      const services: Record<string, unknown> = {
        ...(needsIdentify ? { identify: identify() } : {}),
        ...(options.relayServer === true
          ? {
              circuitRelay: circuitRelayServer({
                reservations: {
                  ...(options.relayDataLimitBytes !== undefined
                    ? { defaultDataLimit: BigInt(options.relayDataLimitBytes) }
                    : {}),
                  ...(options.relayDurationLimitMs !== undefined
                    ? { defaultDurationLimit: options.relayDurationLimitMs }
                    : {}),
                  ...(options.relayMaxReservations !== undefined
                    ? { maxReservations: options.relayMaxReservations }
                    : {}),
                },
              }),
            }
          : {}),
        ...(options.autoNat === true ? { autoNat: autoNAT() } : {}),
        ...(options.dcutr === true ? { dcutr: dcutr() } : {}),
        ...(options.dht === true
          ? {
              // kad-dht declares identify and ping as service dependencies.
              ping: ping(),
              dht: kadDHT({
                protocol: KAD_DHT_PROTOCOL,
                // A mesh runs on loopback and LANs as readily as on the
                // internet, and the default mapper drops private addresses,
                // which would leave every such peer unreachable via the DHT.
                peerInfoMapper: passthroughMapper,
                // Auto-switching to server mode waits for a publicly dialable
                // address, so a LAN-only mesh would be all clients and answer
                // no queries. Joining the mesh DHT means serving it.
                clientMode: false,
              }),
            }
          : {}),
        ...(options.gossip === true
          ? {
              pubsub: gossipsub({
                emitSelf: false,
                allowPublishToZeroTopicPeers: true,
                floodPublish: true,
              }),
            }
          : {}),
      };
      const announce = options.announceAddresses ?? [];
      return await createLibp2p({
        addresses: { listen, ...(announce.length === 0 ? {} : { announce: [...announce] }) },
        transports:
          options.relay === true ? [tcp(), circuitRelayTransport()] : [tcp()],
        connectionEncrypters: [noise()],
        streamMuxers: [yamux()],
        ...(allowedPeers.size === 0
          ? {}
          : { connectionGater: allowlistGater(allowedPeers) }),
        ...(Object.keys(services).length === 0
          ? {}
          : { services: services as ServiceFactoryMap }),
        ...(privateKey === undefined ? {} : { privateKey }),
      });
    })();

    try {
      node = await starting;
      return node;
    } finally {
      // Cleared on both paths: on success `node` is already assigned above, and
      // on failure this leaves the transport startable again — the relay path
      // deliberately retries after a failed create.
      starting = null;
    }
  }

  async function resolveDialTarget(baseUrl: string): Promise<Multiaddr> {
    const libp2p = await ensureNode([]);
    const address = multiaddr(baseUrl);
    if (!isPeerIdOnlyAddress(address)) return address;
    if (options.dht !== true) {
      throw new Error(
        `libp2p transport: cannot dial peer-id-only address ${baseUrl} without dht`,
      );
    }
    const peerId = address.getComponents()[0]!.value!;
    const info = await libp2p.peerRouting
      .findPeer(peerIdFromString(peerId), {
        signal: AbortSignal.timeout(BOOTSTRAP_DIAL_TIMEOUT_MS),
      })
      .catch(() => null);
    const resolved = pickDialAddress(info?.multiaddrs ?? [], peerId);
    if (resolved === null) {
      throw new Error(`libp2p transport: dht could not resolve ${baseUrl}`);
    }
    return resolved;
  }

  return {
    async listen(handler) {
      if (node !== null) {
        throw new Error("libp2p transport: listen() must be the first call");
      }
      // A `<relay>/p2p-circuit` listen address is what makes the transport
      // reserve a slot; the relay flag alone only buys the ability to dial one.
      const relayListen = (options.relayPeers ?? []).map(
        (relay) => `${relay}/p2p-circuit`,
      );
      if (relayListen.length > 0 && options.relay !== true) {
        throw new Error(
          "mesh libp2p transport: relayPeers needs the circuit-relay transport; pass relay: true",
        );
      }
      // Circuit listen needs a live relay. If reservation fails, keep the
      // direct listener — losing local service because a hop is down would
      // make an optional reachability aid into a hard dependency.
      let libp2p: Libp2p;
      try {
        libp2p = await ensureNode(
          relayListen.length > 0 ? [listenAddress, ...relayListen] : [listenAddress],
        );
      } catch (error) {
        if (relayListen.length === 0) throw error;
        libp2p = await ensureNode([listenAddress]);
      }
      await libp2p.handle(
        EXECUTE_PROTOCOL,
        (stream) => {
          void serveStream(stream, handler);
        },
        {
          ...OVER_RELAY,
          maxInboundStreams: options.maxInboundExecuteStreams ?? MAX_INBOUND_EXECUTE_STREAMS,
        },
      );
      await libp2p.handle(CAPABILITIES_PROTOCOL, (stream) => {
        void serveRequest(stream, async () => {
          if (options.getCapabilities === undefined) {
            return notFound("node does not publish capabilities");
          }
          return { capabilities: await options.getCapabilities() };
        });
      }, OVER_RELAY);
      await libp2p.handle(CHECKPOINT_GET_PROTOCOL, (stream) => {
        void serveRequest(stream, async (raw) => {
          const request = CheckpointGetRequestSchema.safeParse(raw);
          if (!request.success) {
            return errorFrame(MeshErrorCode.SchemaInvalid, "invalid checkpoint request");
          }
          const decision = decideCheckpointExport(
            options.checkpointExport,
            request.data.auth,
          );
          if (decision !== "allow") {
            return errorFrame(
              MeshErrorCode.PolicyDeny,
              decision === "closed"
                ? "checkpoint export is disabled on this node"
                : "checkpoint export requires a shared secret",
            );
          }
          const checkpoint = await options.exportCheckpoint?.(request.data.sessionId);
          return checkpoint == null
            ? notFound("no checkpoint for session")
            : { checkpoint };
        });
      }, OVER_RELAY);
      await libp2p.handle(CHECKPOINT_REHYDRATE_PROTOCOL, (stream) => {
        void serveRequest(stream, async (raw) => {
          if (options.rehydrateCheckpoint === undefined) {
            return notFound("node does not accept checkpoints");
          }
          const request = CheckpointRehydrateRequestSchema.safeParse(raw);
          if (!request.success) {
            return errorFrame(
              MeshErrorCode.SchemaInvalid,
              "checkpoint failed schema validation",
            );
          }
          const result = await options.rehydrateCheckpoint(request.data.checkpoint);
          return result.ok ? { ok: true } : { error: result.error };
        });
      }, OVER_RELAY);

      if (options.gossip === true && options.identity !== undefined) {
        const pubsub = getPubSub(libp2p);
        if (pubsub !== null) {
          pubsub.subscribe(GOSSIP_CAPABILITIES_TOPIC);
          // Publish when a peer subscribes to our topic (more reliable than peer:connect).
          pubsub.addEventListener(
            "subscription-change",
            (event: CustomEvent<{ subscriptions: Array<{ topic: string; subscribe: boolean }> }>) => {
              const topicSubs = event.detail.subscriptions ?? [];
              const interested = topicSubs.some(
                (s) => s.topic === GOSSIP_CAPABILITIES_TOPIC && s.subscribe,
              );
              if (interested) {
                void publishLocalCapabilities(libp2p, options);
              }
            },
          );
        }
      }

      // Sequential and bounded: a bootstrap list is operator-sized, and a peer
      // that is down must cost a timeout, not a hung startup.
      for (const peer of options.bootstrapPeers ?? []) {
        try {
          await libp2p.dial(multiaddr(peer), {
            signal: AbortSignal.timeout(BOOTSTRAP_DIAL_TIMEOUT_MS),
          });
        } catch {
          // A mesh whose bootstrap peer is offline still serves its own work;
          // the DHT just has nowhere to start until that peer returns.
        }
      }

      const address = libp2p.getMultiaddrs().at(0);
      if (address === undefined) {
        throw new Error(`libp2p transport: no listen address for ${listenAddress}`);
      }
      return { baseUrl: address.toString() };
    },

    async dial(baseUrl) {
      const libp2p = await ensureNode([]);
      const connection = await libp2p.dial(await resolveDialTarget(baseUrl));
      // libp2p dedupes dials, so two handles to the same peer share one
      // Connection. A handle therefore owns its streams, not the connection —
      // closing the connection would tear down a sibling handle's live stream.
      // Connection lifetime belongs to the connection manager and to
      // transport.close(), which stops the host.
      const handle = new AbortController();

      return {
        execute(envelope, executeOptions): AsyncIterable<ExecutionEvent> {
          const signal =
            executeOptions?.signal === undefined
              ? handle.signal
              : AbortSignal.any([handle.signal, executeOptions.signal]);
          return streamExecute(
            connection.newStream(EXECUTE_PROTOCOL, OVER_RELAY),
            envelope,
            { ...executeOptions, signal },
          );
        },
        async close() {
          handle.abort();
        },
      } satisfies PeerConnection;
    },

    async request(address, protocol, payload) {
      const libp2p = await ensureNode([]);
      const connection = await libp2p.dial(await resolveDialTarget(address));
      const stream = await connection.newStream(protocol, OVER_RELAY);
      try {
        stream.send(encodeLine(payload));
        for await (const line of readLines(stream)) {
          return JSON.parse(line);
        }
        throw new Error(`mesh libp2p transport: no response on ${protocol}`);
      } finally {
        if (stream.status === "open") {
          await stream.close();
        }
      }
    },

    async findPeer(peerId, findOptions) {
      if (node === null) throw new Error("libp2p transport: not started");
      if (options.dht !== true) throw new Error("libp2p transport: dht not enabled");

      // libp2p throws NotFoundError when the query completes without an
      // answer; "nobody in this mesh knows" is a result, not a failure.
      const info = await node.peerRouting
        .findPeer(peerIdFromString(peerId), findOptions)
        .catch(() => null);
      const picked = pickDialAddress(info?.multiaddrs ?? [], peerId);
      return picked?.toString() ?? null;
    },

    multiaddrs() {
      return node === null ? [] : node.getMultiaddrs().map((address) => address.toString());
    },

    subscribeCapabilities(onRecord) {
      if (node === null) throw new Error("libp2p transport: not started");
      const pubsub = getPubSub(node);
      if (pubsub === null) throw new Error("libp2p transport: gossip not enabled");

      return subscribeCapabilityRecords(pubsub, onRecord);
    },

    async close() {
      closed = true;
      // A create that is still in flight must be awaited, or its host leaks.
      const pending = starting;
      if (pending !== null) {
        const started = await pending.catch(() => null);
        if (started !== null) node = started;
      }
      await node?.stop();
      node = null;
    },
  };
}

export async function fetchCapabilitiesLibp2p(
  transport: Libp2pPeerTransport,
  address: string,
): Promise<NodeCapabilities> {
  const response = CapabilitiesResponseSchema.parse(
    await transport.request(address, CAPABILITIES_PROTOCOL, {}),
  );
  if ("error" in response) {
    throw new Error(
      `mesh libp2p transport: capabilities failed with ${response.error.code}`,
    );
  }
  return response.capabilities;
}

/**
 * Null when the peer has no checkpoint for the session (or exports none).
 * `token` is the shared secret a peer guarding its export expects.
 */
export async function fetchCheckpointLibp2p(
  transport: Libp2pPeerTransport,
  address: string,
  sessionId: string,
  options?: { token?: string },
): Promise<SessionCheckpoint | null> {
  const response = CheckpointGetResponseSchema.parse(
    await transport.request(address, CHECKPOINT_GET_PROTOCOL, {
      sessionId,
      ...(options?.token === undefined ? {} : { auth: options.token }),
    }),
  );
  if ("error" in response) {
    if (response.error.code === MeshErrorCode.NotFound) {
      return null;
    }
    throw new Error(
      `mesh libp2p transport: checkpoint fetch failed with ${response.error.code}`,
    );
  }
  return response.checkpoint;
}

export async function rehydrateCheckpointLibp2p(
  transport: Libp2pPeerTransport,
  address: string,
  checkpoint: SessionCheckpoint,
): Promise<Result<void, PublicMeshError>> {
  const response = CheckpointRehydrateResponseSchema.parse(
    await transport.request(address, CHECKPOINT_REHYDRATE_PROTOCOL, { checkpoint }),
  );
  return "error" in response ? err(response.error) : ok(undefined);
}

function errorFrame(code: MeshErrorCode, message: string): { error: PublicMeshError } {
  return { error: publicError(code, message) };
}

function notFound(message: string): { error: PublicMeshError } {
  return errorFrame(MeshErrorCode.NotFound, message);
}

/** Reads one JSON request line, writes one JSON response line, closes. */
async function serveRequest(
  stream: Stream,
  respond: (request: unknown) => Promise<unknown>,
): Promise<void> {
  try {
    const lines = readLines(stream)[Symbol.asyncIterator]();
    const first = await lines.next();
    if (first.done === true) {
      await stream.close();
      return;
    }
    stream.send(encodeLine(await respond(JSON.parse(first.value))));
    if (stream.writableNeedsDrain) {
      await stream.onDrain();
    }
    await stream.close();
  } catch (cause) {
    stream.abort(cause instanceof Error ? cause : new Error(String(cause)));
  }
}

async function serveStream(
  stream: Stream,
  handler: IncomingExecuteHandler,
): Promise<void> {
  // A premature client disconnect and normal completion both close the stream;
  // in the latter case the handler has already finished.
  const controller = new AbortController();
  stream.addEventListener("close", () => controller.abort());

  try {
    const lines = readLines(stream)[Symbol.asyncIterator]();
    const first = await lines.next();
    if (first.done === true) {
      await stream.close();
      return;
    }

    const request = ExecuteRequestSchema.safeParse(JSON.parse(first.value));
    if (!request.success) {
      stream.send(
        encodeLine({
          ...errorFrame(MeshErrorCode.SchemaInvalid, "envelope failed schema validation"),
        }),
      );
      await stream.close();
      return;
    }

    const { envelope, resumeFromSequence } = request.data;
    const events = handler(envelope, {
      signal: controller.signal,
      ...(resumeFromSequence === undefined ? {} : { resumeFromSequence }),
    });

    for await (const event of events) {
      stream.send(encodeLine({ event }));
      if (stream.writableNeedsDrain) {
        await stream.onDrain();
      }
    }
    await stream.close();
  } catch (cause) {
    stream.abort(cause instanceof Error ? cause : new Error(String(cause)));
  }
}

async function* streamExecute(
  pending: Promise<Stream>,
  envelope: Envelope,
  options?: { resumeFromSequence?: number; signal?: AbortSignal },
): AsyncIterable<ExecutionEvent> {
  const stream = await pending;
  const onAbort = (): void => stream.abort(new Error("mesh libp2p transport: aborted"));
  if (options?.signal?.aborted === true) {
    onAbort();
    return;
  }
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    stream.send(
      encodeLine({
        envelope,
        ...(options?.resumeFromSequence === undefined
          ? {}
          : { resumeFromSequence: options.resumeFromSequence }),
      }),
    );
    if (stream.writableNeedsDrain) {
      await stream.onDrain();
    }

    for await (const line of readLines(stream)) {
      const frame = ExecuteResponseSchema.parse(JSON.parse(line));
      if ("error" in frame) {
        throw new Error(
          `mesh libp2p transport: execute failed with ${frame.error.code}`,
        );
      }
      yield frame.event;
    }
    await stream.close();
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
    // Reached when the consumer stops iterating early: reset so the peer stops
    // executing instead of writing into a stream nobody reads.
    if (stream.status === "open") {
      stream.abort(new Error("mesh libp2p transport: stream abandoned"));
    }
  }
}
