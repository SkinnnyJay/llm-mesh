/** The libp2p PeerTransport factory. */
import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { autoNAT } from "@libp2p/autonat";
import { circuitRelayServer, circuitRelayTransport } from "@libp2p/circuit-relay-v2";
import { dcutr } from "@libp2p/dcutr";
import { gossipsub } from "@libp2p/gossipsub";
import { identify } from "@libp2p/identify";
import type { Libp2p, PrivateKey } from "@libp2p/interface";
import { kadDHT, passthroughMapper } from "@libp2p/kad-dht";
import { peerIdFromString } from "@libp2p/peer-id";
import { ping } from "@libp2p/ping";
import { tcp } from "@libp2p/tcp";
import { MeshErrorCode } from "@mesh/domain";
import { loadOrCreateIdentitySeed } from "@mesh/identity";
import { decideCheckpointExport } from "@mesh/protocol";
import type { ExecutionEvent, PeerConnection } from "@mesh/protocol";
import { multiaddr, type Multiaddr } from "@multiformats/multiaddr";
import { createLibp2p, type ServiceFactoryMap } from "libp2p";
import { isPeerIdOnlyAddress, pickDialAddress } from "./addresses.js";
import { getPubSub, publishLocalCapabilities } from "./capability-gossip.js";
import { streamExecute } from "./client.js";
import {
  GOSSIP_CAPABILITIES_TOPIC,
  subscribeCapabilityRecords,
} from "./gossip.js";
import {
  allowedPeerId,
  allowlistGater,
  createLibp2pPrivateKeyFromSeed,
} from "./peer-ids.js";
import { errorFrame, notFound, serveRequest, serveStream } from "./serve.js";
import {
  BOOTSTRAP_DIAL_TIMEOUT_MS,
  CONTROL_PLANE_TIMEOUT_MS,
  KAD_DHT_PROTOCOL,
  MAX_INBOUND_EXECUTE_STREAMS,
  OVER_RELAY,
  type Libp2pPeerTransport,
  type Libp2pPeerTransportOptions,
} from "./types.js";
import {
  CAPABILITIES_PROTOCOL,
  CheckpointGetRequestSchema,
  CheckpointRehydrateRequestSchema,
  CHECKPOINT_GET_PROTOCOL,
  CHECKPOINT_REHYDRATE_PROTOCOL,
  encodeLine,
  EXECUTE_PROTOCOL,
  readLines,
} from "./wire.js";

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
          const result = await options.rehydrateCheckpoint(
            request.data.checkpoint,
            request.data.proof,
            request.data.grant,
          );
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
      // One deadline over dial, open and answer. A peer that accepts the
      // stream and never writes would otherwise hold it open forever.
      const signal = AbortSignal.timeout(
        options.controlPlaneTimeoutMs ?? CONTROL_PLANE_TIMEOUT_MS,
      );
      const libp2p = await ensureNode([]);
      const connection = await libp2p.dial(await resolveDialTarget(address), { signal });
      const stream = await connection.newStream(protocol, { ...OVER_RELAY, signal });
      const onTimeout = (): void =>
        stream.abort(new Error(`mesh libp2p transport: ${protocol} timed out`));
      signal.addEventListener("abort", onTimeout, { once: true });
      try {
        stream.send(encodeLine(payload));
        for await (const line of readLines(stream)) {
          return JSON.parse(line);
        }
        throw new Error(`mesh libp2p transport: no response on ${protocol}`);
      } finally {
        signal.removeEventListener("abort", onTimeout);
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



