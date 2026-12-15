import { chmod, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSoftwareAttestationProvider, issueNodeProfile } from "@mesh/attest";
import { asSessionId } from "@mesh/domain";
import { createMdnsDiscovery } from "@mesh/discovery-mdns";
import { createNostrDiscovery } from "@mesh/discovery-nostr";
import { loadOrCreateIdentity } from "@mesh/identity";
import { createSilentLogger } from "@mesh/logging";
import { createInProcessNode, type InProcessNode } from "@mesh/node-core";
import { SignedGrantSchema, type SignedGrant } from "@mesh/protocol";
import type {
  CheckpointPushProof,
  IncomingExecuteHandler,
  NodeCapabilities,
  SessionCheckpoint,
} from "@mesh/protocol";
import { createSqliteMeshStore } from "@mesh/session-sqlite";
import {
  createHttpPeerTransport,
  fetchCapabilities,
  fetchCheckpointHttp,
  rehydrateCheckpointHttp,
} from "@mesh/transport-http";
import { createGossipedExecutors } from "./gossiped-executors.js";
import { loadLibp2p, type Libp2pBundle } from "./libp2p-bundle.js";
import {
  isIpv4,
  isLibp2pAddress,
  reachesBeyondLoopback,
  toMultiaddr,
} from "./addresses.js";
import {
  healthProbe,
  mergeDiscoveredPeers,
  realBrowse,
  realNostrBrowse,
} from "./discovery.js";
import {
  assertBindAllowed,
  resolveCheckpointExport,
  StartNodeOptionsSchema,
  type StartNodeOptions,
  type TransportMode,
} from "./options.js";
import { selectExecutor } from "./executor-factory.js";
import { DEFAULT_TRUST_PROFILE } from "@mesh/protocol";

/** Fast liveness probe budget used while choosing among configured HTTP peers. */

export interface RunningNode {
  /** HTTP base url, or the libp2p multiaddr when only libp2p is bound. */
  readonly baseUrl: string;
  /** Dialable libp2p multiaddr, present when libp2p is bound. */
  readonly libp2pUrl?: string;
  /**
   * Every libp2p address this node listens on. A node holding a relay
   * reservation is reachable at a relayed address that is not `libp2pUrl`.
   */
  readonly libp2pUrls?: readonly string[];
  /** Relays that accepted this node's announcement, present when --nostr is on. */
  readonly nostrRelaysAccepted?: readonly string[];
  readonly nodeId: string;
  stop(): Promise<void>;
}

export interface NodeStats {
  nodeId: string;
  startedAtMs: number;
  baseUrl: string;
  sessionCount: number;
  peerCount: number;
  transport: TransportMode;
}

export async function startNode(options: StartNodeOptions): Promise<RunningNode> {
  const {
    host,
    port,
    insecure,
    dataDir,
    executor,
    ollamaUrl,
    model,
    peers,
    transport,
    libp2pPort,
    announceAddresses,
    relay,
    relayServer,
    relayPeers,
    relayDataLimitBytes,
    relayDurationLimitMs,
    relayMaxReservations,
    autoNat,
    dcutr,
    dht,
    bootstrapPeers,
    mdns,
    mdnsHost,
    mdnsPeers,
    mdnsPeersTimeoutMs,
    nostrRelays,
    nostrAnnouncers,
    nostr,
    nostrPeers,
    nostrPeersTimeoutMs,
    gossip,
    allowedPeers,
    allowedCheckpointIssuers,
    requireAllowedIssuers,
    allowOpenRehydrate,
    allowCliAgentPublic,
    trustedGrantRoots,
    grant: grantPath,
    deniedSenders,
    maxConcurrentPerSender,
    maxRequestsPerMinutePerSender,
    maxConnectionsPerAddress,
    maxConnections,
    trustedProxies,
    requireCheckpointProof,
    cliAgentBinary,
    cliAgentAgent,
    cliAgentWorkspaceRoot,
    cliAgentAllowedEnv,
    cliAgentTimeoutSeconds,
    checkpointToken,
    allowOpenCheckpoints,
    browsePeers,
    browseNostrPeers,
    tlsCertPath,
    tlsKeyPath,
    logger: providedLogger,
  } = StartNodeOptionsSchema.parse(options);

  const logger = (providedLogger ?? createSilentLogger()).child({
    component: "mesh-node",
  });

  if ((tlsCertPath === undefined) !== (tlsKeyPath === undefined)) {
    throw new Error("--tls-cert and --tls-key must be provided together");
  }
  const hasTls = tlsCertPath !== undefined && tlsKeyPath !== undefined;

  const wantsHttp = transport === "http" || transport === "both";
  const wantsLibp2p = transport === "libp2p" || transport === "both";

  if ((relay || relayServer || relayPeers.length > 0) && !wantsLibp2p) {
    throw new Error("circuit relay is a libp2p feature; use --transport libp2p or both");
  }
  if (relayPeers.length > 0 && !relay) {
    throw new Error("--relay-peer reserves a slot on a relay; pass --relay too");
  }
  if ((autoNat || dcutr) && !wantsLibp2p) {
    throw new Error(
      "NAT traversal is a libp2p feature; use --transport libp2p or both",
    );
  }
  if (gossip && !wantsLibp2p) {
    throw new Error("gossip is a libp2p feature; use --transport libp2p or both");
  }
  if ((dht || bootstrapPeers.length > 0) && !wantsLibp2p) {
    throw new Error(
      "the DHT is a libp2p feature; use --transport libp2p or both",
    );
  }
  if (bootstrapPeers.length > 0 && !dht) {
    throw new Error("--bootstrap seeds the DHT routing table; pass --dht too");
  }
  if ((libp2pPort !== 0 || announceAddresses.length > 0) && !wantsLibp2p) {
    throw new Error(
      "--libp2p-port and --announce configure the libp2p listener; use --transport libp2p or both",
    );
  }
  const announceNeedsFixedPort = announceAddresses.some(
    (address) => address.includes("/tcp/") && !address.includes("p2p-circuit"),
  );
  if (announceNeedsFixedPort && libp2pPort === 0) {
    throw new Error(
      "--announce with a /tcp/ address needs a fixed --libp2p-port; an ephemeral bind cannot match a published port",
    );
  }
  if (allowedPeers.length > 0 && !wantsLibp2p) {
    throw new Error(
      "--allowed-peer gates libp2p connections; use --transport libp2p or both",
    );
  }
  if (requireAllowedIssuers && allowedCheckpointIssuers.length === 0) {
    throw new Error(
      "refusing to start: pass --allowed-issuer <nodeId> or drop --require-allowed-issuers",
    );
  }

  // TLS listener does not require --insecure for non-loopback; cleartext does.
  // libp2p links are Noise-encrypted and never need the gate. This one stays
  // keyed to the bind host on purpose: it is about cleartext on the wire, not
  // about who can reach the node.
  if (wantsHttp) assertBindAllowed(host, insecure, hasTls);

  // Everything below asks "can strangers reach this node", which the bind host
  // alone does not answer: a relay reservation is dialable from anywhere while
  // the bind stays on loopback.
  const reachable = reachesBeyondLoopback({
    host,
    relayPeers,
    announceAddresses,
    transport,
    peers: peers.map((peer) => peer.baseUrl),
    bootstrapPeers,
    dht,
  });

  const nodeGrant =
    grantPath === undefined ? undefined : await readNodeGrant(grantPath);

  const malformedRoot = trustedGrantRoots.find(
    (root) => !/^[0-9a-f]{64}$/.test(root),
  );
  if (malformedRoot !== undefined) {
    throw new Error(
      `--grant-root must be 64 lowercase hex chars (an Ed25519 public key); got "${malformedRoot}"`,
    );
  }

  const malformedDeny = deniedSenders.find(
    (sender) => !/^node_[0-9a-f]{32}$/.test(sender),
  );
  if (malformedDeny !== undefined) {
    throw new Error(
      `--deny-sender must be a node id ("node_" + 32 lowercase hex chars); got "${malformedDeny}"`,
    );
  }

  // D0: cli-agent executor has tool-executing capability (file I/O, shell).
  // Refuse non-loopback binds unless the operator explicitly opts in with
  // --allow-cli-agent-public. On loopback, only local processes can reach the
  // node so the risk is bounded; beyond loopback the escape hatch is required.
  if (executor.includes("cli-agent") && reachable && !allowCliAgentPublic) {
    throw new Error(
      "refusing cli-agent executor on a node reachable beyond loopback; pass --allow-cli-agent-public, or drop --relay-peer/--announce and bind to 127.0.0.1",
    );
  }

  if (reachable && allowedCheckpointIssuers.length === 0 && !allowOpenRehydrate) {
    throw new Error(
      "refusing to start beyond loopback with an open rehydrate door; pass --allowed-issuer <nodeId> (or MESH_ALLOWED_ISSUERS), or --allow-open-rehydrate to accept the risk",
    );
  }
  if (mdns && !wantsHttp) {
    throw new Error("--mdns advertises an http url; use --transport http or both");
  }
  if ((nostr || nostrPeers) && nostrRelays.length === 0) {
    throw new Error(
      "--nostr and --nostr-peers need at least one --nostr-relay <wss://…> (or MESH_NOSTR_RELAYS); there is no default relay set",
    );
  }

  const tls =
    hasTls
      ? { cert: await readFile(tlsCertPath!), key: await readFile(tlsKeyPath!) }
      : undefined;

  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  if (os.platform() !== "win32") {
    await chmod(dataDir, 0o700);
  }
  const disposers: Array<() => Promise<void> | void> = [];

  async function disposeAll(): Promise<void> {
    const errors: unknown[] = [];
    for (let dispose = disposers.pop(); dispose !== undefined; dispose = disposers.pop()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  }

  const meshStore = createSqliteMeshStore(path.join(dataDir, "sessions.sqlite"));
  disposers.push(() => meshStore.close());

  const identityPath = path.join(dataDir, "identity.json");
  const identity = await loadOrCreateIdentity(identityPath);
  const nodeId = await identity.getNodeId();

  const startedAtMs = Date.now();
  let resolvedBaseUrl = "";

  const getCapabilities = (): NodeCapabilities => ({
    protocol: "mesh/1",
    nodeId,
    executors: selectedAll.map((entry) => entry.kind),
    trustProfile: DEFAULT_TRUST_PROFILE,
    ...(selectedAll.some((entry) => entry.toolExecuting) ? { toolExecuting: true } : {}),
  });

  const selectedAll = await Promise.all(
    executor.map((kind) =>
      selectExecutor({
        kind,
        ollamaUrl,
    model,
    cliAgentBinary,
    cliAgentAgent,
        cliAgentWorkspaceRoot: cliAgentWorkspaceRoot ?? dataDir,
        cliAgentTimeoutSeconds,
        cliAgentAllowedEnv,
        transport,
      }),
    ),
  );
  // The first that is not tool-executing is what an unqualified request gets,
  // and the one whose claims describe this node in its signed profile.
  const selected = selectedAll.find((entry) => !entry.toolExecuting) ?? selectedAll[0]!;

  const attestation = createSoftwareAttestationProvider({
    identity,
    claims: selected.claims,
  });

  const getProfile = () => {
    const capabilities = getCapabilities();
    return issueNodeProfile({
      identity,
      trustProfile: capabilities.trustProfile,
      executors: capabilities.executors,
      ...(selected.models.length > 0 ? { models: [...selected.models] } : {}),
    });
  };

  // The transports must exist before the node (which dials through them), so
  // the checkpoint hooks reach the node lazily.
  let node: InProcessNode;
  const exportCheckpoint = (sessionId: string) =>
    node.exportCheckpoint(asSessionId(sessionId));
  const rehydrateCheckpoint = (
    checkpoint: SessionCheckpoint,
    proof?: CheckpointPushProof,
    grant?: SignedGrant,
  ) => node.rehydrateCheckpoint(checkpoint, proof, grant);

  const checkpointExport = resolveCheckpointExport(
    reachable,
    checkpointToken,
    allowOpenCheckpoints,
  );
  const peerCheckpointAuth =
    checkpointToken === undefined ? undefined : { token: checkpointToken };

  const httpTransport = createHttpPeerTransport({
    host,
    port,
    nodeId,
    maxConnectionsPerAddress,
    maxConnections,
    uncappedAddresses: trustedProxies,
    ...(tls !== undefined ? { https: tls } : {}),
    getCapabilities,
    getStats: async () => ({
      nodeId: nodeId as string,
      startedAtMs,
      baseUrl: resolvedBaseUrl,
      sessionCount: await meshStore.sessionCount(),
      peerCount: peers.length,
      transport,
    }),
    getAttestation: () => attestation.issue(),
    issueAttestation: (challenge) => attestation.issue({ challenge }),
    getProfile,
    exportCheckpoint,
    checkpointExport,
    rehydrateCheckpoint,
  });
  disposers.push(() => httpTransport.close());
  const dhtSeeds =
    bootstrapPeers.length > 0
      ? bootstrapPeers
      : peers.map((peer) => peer.baseUrl).filter(isLibp2pAddress);

  const libp2p: Libp2pBundle | null = wantsLibp2p
    ? await loadLibp2p({
        listenAddress: `/ip4/${isIpv4(host) ? host : "127.0.0.1"}/tcp/${libp2pPort}`,
        ...(announceAddresses.length > 0
          ? { announceAddresses: announceAddresses.map(toMultiaddr) }
          : {}),
        identityPath,
        identity,
        relay,
        relayServer,
        relayPeers: relayPeers.map(toMultiaddr),
        ...(relayDataLimitBytes === undefined ? {} : { relayDataLimitBytes }),
        ...(relayDurationLimitMs === undefined ? {} : { relayDurationLimitMs }),
        ...(relayMaxReservations === undefined ? {} : { relayMaxReservations }),
        autoNat,
        dcutr,
        gossip,
        dht,
        ...(dht ? { bootstrapPeers: dhtSeeds.map(toMultiaddr) } : {}),
        allowedPeers: allowedPeers.map(toMultiaddr),
        getCapabilities,
        exportCheckpoint,
        checkpointExport,
        rehydrateCheckpoint,
      })
    : null;
  if (libp2p !== null) disposers.push(() => libp2p.transport.close());
  const gossiped = libp2p !== null && gossip ? createGossipedExecutors() : null;

  node = createInProcessNode({
    identity,
    logger: logger.child({ nodeId: nodeId as string }),
    executors: selectedAll.map((entry) => ({
      kind: entry.kind,
      executor: entry.executor,
      ...(entry.toolExecuting ? { toolExecuting: true } : {}),
    })),
    replayMemory: meshStore.replayMemory,
    sessionStore: meshStore.sessionStore,
    peers,
    ...(allowedCheckpointIssuers.length > 0
      ? { allowedCheckpointIssuers }
      : {}),
    ...(selectedAll.some((entry) => entry.toolExecuting)
      ? { toolExecutingExecutor: true, allowCliAgentPublic }
      : {}),
    ...(trustedGrantRoots.length > 0
      ? { trustedGrantRoots, executorKind: selected.kind }
      : {}),
    ...(deniedSenders.length > 0 ? { deniedSenders } : {}),
    ...(nodeGrant === undefined ? {} : { grant: nodeGrant }),
    maxConcurrentPerSender,
    maxRequestsPerMinutePerSender,
    ...(requireCheckpointProof ? { requireCheckpointProof } : {}),
    dial: (peerUrl) => {
      if (!isLibp2pAddress(peerUrl)) return httpTransport.dial(peerUrl);
      return requireLibp2p(libp2p, peerUrl).transport.dial(toMultiaddr(peerUrl));
    },
    probe: healthProbe,
    peerExecutors: async (peerUrl) => {
      if (!isLibp2pAddress(peerUrl)) return (await fetchCapabilities(peerUrl)).executors;
      return (
        gossiped?.lookup(peerUrl) ??
        (await requireLibp2p(libp2p, peerUrl).fetchCapabilities(toMultiaddr(peerUrl)))
          .executors
      );
    },
    fetchPeerCheckpoint: (peerUrl, sessionId) =>
      isLibp2pAddress(peerUrl)
        ? requireLibp2p(libp2p, peerUrl).fetchCheckpoint(
            toMultiaddr(peerUrl),
            sessionId,
            peerCheckpointAuth,
          )
        : fetchCheckpointHttp(peerUrl, sessionId, peerCheckpointAuth),
    pushPeerCheckpoint: (peerUrl, checkpoint, proof) =>
      isLibp2pAddress(peerUrl)
        ? requireLibp2p(libp2p, peerUrl).rehydrateCheckpoint(
            toMultiaddr(peerUrl),
            checkpoint,
            proof,
          )
        : rehydrateCheckpointHttp(peerUrl, checkpoint, proof),
  });

  const handle: IncomingExecuteHandler = (envelope, handleOptions) =>
    node.handle(envelope, handleOptions);

  let httpBaseUrl: string | null = null;
  let libp2pUrl: string | null = null;
  try {
    if (wantsHttp) {
      ({ baseUrl: httpBaseUrl } = await httpTransport.listen(handle));
      resolvedBaseUrl = httpBaseUrl;
    }
    if (libp2p !== null) {
      ({ baseUrl: libp2pUrl } = await libp2p.transport.listen(handle));
      if (httpBaseUrl === null) resolvedBaseUrl = libp2pUrl;
      const subscribe = libp2p.transport.subscribeCapabilities;
      if (gossiped !== null && subscribe !== undefined) {
        disposers.push(subscribe((record) => gossiped.remember(record)));
      }
    }
  } catch (error) {
    await disposeAll().catch(() => undefined);
    throw error;
  }

  let nostrRelaysAccepted: string[] = [];
  try {
    if (mdns && httpBaseUrl !== null) {
      const boundPort = Number(new URL(httpBaseUrl).port);
      const mdnsDiscovery = createMdnsDiscovery({
        nodeId: nodeId as string,
        port: boundPort,
        host: mdnsHost ?? host,
      });
      disposers.push(() => mdnsDiscovery.close());
      await mdnsDiscovery.advertise();
    }

    if (mdnsPeers) {
      await mergeDiscoveredPeers(peers, {
        browse: browsePeers ?? realBrowse(nodeId as string),
        timeoutMs: mdnsPeersTimeoutMs,
        selfNodeId: nodeId as string,
        selfBaseUrl: resolvedBaseUrl,
      });
    }

    if (nostr) {
    const relayed = (libp2p?.transport.multiaddrs() ?? []).find((address) =>
      address.includes("/p2p-circuit"),
    );
    const announcer = createNostrDiscovery({
      relays: nostrRelays,
      nodeId: nodeId as string,
      baseUrl: relayed ?? resolvedBaseUrl,
      identity,
    });
    disposers.push(() => announcer.close());
    try {
      nostrRelaysAccepted = await announcer.advertise();
    } catch (error) {
      logger.warn({
        event: "nostr.advertise_failed",
        relayCount: nostrRelays.length,
        reason: (error as Error).message,
      });
    }
    }

    if (nostrPeers) {
      await mergeDiscoveredPeers(peers, {
        browse:
          browseNostrPeers ??
          realNostrBrowse(nostrRelays, nodeId as string, resolvedBaseUrl, nostrAnnouncers),
        timeoutMs: nostrPeersTimeoutMs,
        selfNodeId: nodeId as string,
        selfBaseUrl: resolvedBaseUrl,
      });
    }
  } catch (error) {
    await disposeAll().catch(() => undefined);
    throw error;
  }

  logger.info({
    event: "node.started",
    nodeId: nodeId as string,
    baseUrl: resolvedBaseUrl,
    ...(libp2pUrl === null ? {} : { libp2pUrl }),
    transport,
    executor,
    peerCount: peers.length,
    mdns,
    nostr,
  });

  let stopPromise: Promise<void> | undefined;
  return {
    baseUrl: resolvedBaseUrl,
    ...(libp2pUrl === null
      ? {}
      : { libp2pUrl, libp2pUrls: libp2p!.transport.multiaddrs() }),
    ...(nostr ? { nostrRelaysAccepted } : {}),
    nodeId: nodeId as string,
    async stop() {
      stopPromise ??= (async () => {
        await disposeAll();
        logger.info({
          event: "node.stopped",
          nodeId: nodeId as string,
          baseUrl: resolvedBaseUrl,
        });
        await logger.flush();
      })();
      await stopPromise;
    },
  };
}

function requireLibp2p(bundle: Libp2pBundle | null, peerUrl: string): Libp2pBundle {
  if (bundle === null) {
    throw new Error(`cannot dial ${peerUrl} without --transport libp2p|both`);
  }
  return bundle;
}

async function readNodeGrant(grantPath: string): Promise<SignedGrant> {
  let raw: string;
  try {
    raw = await readFile(grantPath, "utf8");
  } catch {
    throw new Error(`--grant: cannot read ${grantPath}`);
  }
  let parsed;
  try {
    parsed = SignedGrantSchema.safeParse(JSON.parse(raw));
  } catch {
    throw new Error(`--grant: ${grantPath} is not valid JSON`);
  }
  if (!parsed.success) {
    throw new Error(`--grant: ${grantPath} is not a valid grant`);
  }
  return parsed.data;
}
