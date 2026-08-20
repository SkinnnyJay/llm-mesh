import { chmod, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSoftwareAttestationProvider, issueNodeProfile } from "@mesh/attest";
import { asSessionId } from "@mesh/domain";
import { createMdnsDiscovery } from "@mesh/discovery-mdns";
import { createNostrDiscovery } from "@mesh/discovery-nostr";
import {
  createCliAgentExecutor,
  normalizeCliAgentName,
} from "@mesh/executor-cli-agent";
import { createOllamaExecutor, probeOllamaModelDigest } from "@mesh/executor-ollama";
import { loadOrCreateIdentity } from "@mesh/identity";
import { createSilentLogger, type MeshLogger } from "@mesh/logging";
import { createInProcessNode, type InProcessNode } from "@mesh/node-core";
import type {
  CheckpointExportPolicy,
  IncomingExecuteHandler,
  NodeCapabilities,
  SessionCheckpoint,
} from "@mesh/protocol";
import { createSqliteMeshStore } from "@mesh/session-sqlite";
import { createFakeExecutor } from "@mesh/testing";
import {
  createHttpPeerTransport,
  fetchCheckpointHttp,
  fetchWithTimeout,
  rehydrateCheckpointHttp,
} from "@mesh/transport-http";
import {
  createLibp2pPeerTransport,
  fetchCheckpointLibp2p,
  rehydrateCheckpointLibp2p,
  type Libp2pPeerTransport,
} from "@mesh/transport-libp2p";
import { z } from "zod";

/** Fast liveness probe budget used while choosing among configured HTTP peers. */
const HEALTH_PROBE_TIMEOUT_MS = 300;

/** libp2p peers are multiaddrs, optionally written with a `libp2p:` scheme. */
function isLibp2pAddress(address: string): boolean {
  return address.startsWith("/") || address.startsWith("libp2p:");
}

function toMultiaddr(address: string): string {
  return address.startsWith("libp2p:")
    ? address.slice("libp2p:".length)
    : address;
}

function isDialableAddress(address: string): boolean {
  return isLibp2pAddress(address)
    ? toMultiaddr(address).startsWith("/")
    : z.url().safeParse(address).success;
}

const PeerOptionSchema = z
  .object({
    baseUrl: z
      .string()
      .refine(isDialableAddress, "peer must be an http url or a libp2p multiaddr"),
    trustProfile: z.enum(["owned", "public"]).default("owned"),
  })
  .strict();

export const StartNodeOptionsSchema = z
  .object({
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(8787),
  insecure: z.boolean().default(false),
  dataDir: z.string().min(1),
  executor: z.enum(["fake", "ollama", "cli-agent"]).default("fake"),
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
    libp2pPort: z.number().int().min(0).max(65535).default(0),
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

interface PeerAnnouncement {
  baseUrl: string;
  nodeId?: string;
}

/**
 * The signal ends the browse. Both discovery adapters stop their iterator when
 * it fires, which is what lets the merge below finish without cancelling an
 * iterator whose `next()` is still pending — a `return()` queued behind a
 * pending `next()` never runs.
 */
type BrowsePeers = (signal: AbortSignal) => AsyncIterable<PeerAnnouncement>;

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/**
 * A checkpoint is the session transcript, so the export route follows the
 * reach of the node: open on loopback, secret-gated when a token is set, and
 * shut on a reachable node that named neither.
 */
function resolveCheckpointExport(
  host: string,
  token: string | undefined,
  allowOpen: boolean,
): CheckpointExportPolicy {
  if (token !== undefined) return { mode: "token", token };
  return isLoopback(host) || allowOpen ? { mode: "open" } : { mode: "closed" };
}

function assertBindAllowed(host: string, insecure: boolean, hasTls: boolean): void {
  if (isLoopback(host)) return;
  if (!insecure && !hasTls) {
    throw new Error(
      "refusing non-loopback cleartext bind; pass --insecure, use --tls-cert+--tls-key, or bind to 127.0.0.1",
    );
  }
}

export type StartNodeOptions = z.input<typeof StartNodeOptionsSchema>;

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
  transport: "http" | "libp2p" | "both";
}

async function healthProbe(baseUrl: string): Promise<boolean> {
  // libp2p peers have no cheap health route; a failed dial retires them instead.
  if (isLibp2pAddress(baseUrl)) return true;
  try {
    const res = await fetchWithTimeout(`${baseUrl}/health`, {}, HEALTH_PROBE_TIMEOUT_MS);
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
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
    nostr,
    nostrPeers,
    nostrPeersTimeoutMs,
    gossip,
    allowedPeers,
    allowedCheckpointIssuers,
    requireAllowedIssuers,
    allowOpenRehydrate,
    allowCliAgentPublic,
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
  // Reserving a slot means listening on `<relay>/p2p-circuit`, which only the
  // circuit transport can bind.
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
  // A seed list nothing reads still reads as "the DHT is on", which it is not.
  if (bootstrapPeers.length > 0 && !dht) {
    throw new Error("--bootstrap seeds the DHT routing table; pass --dht too");
  }
  // Silently ignoring an allowlist is the dangerous direction, so an allowlist
  // without a libp2p listener is a startup error rather than a no-op.
  if ((libp2pPort !== 0 || announceAddresses.length > 0) && !wantsLibp2p) {
    throw new Error(
      "--libp2p-port and --announce configure the libp2p listener; use --transport libp2p or both",
    );
  }
  // A direct TCP announce that does not match the bind is an undialable lie.
  // Circuit announces (`…/p2p-circuit`) are hop addresses, not bind ports.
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
  // libp2p links are Noise-encrypted and never need the gate.
  if (wantsHttp) assertBindAllowed(host, insecure, hasTls);

  // D0: cli-agent executor has tool-executing capability (file I/O, shell).
  // Refuse non-loopback binds unless the operator explicitly opts in with
  // --allow-cli-agent-public. On loopback, only local processes can reach the
  // node so the risk is bounded; beyond loopback the escape hatch is required.
  if (executor === "cli-agent" && !isLoopback(host) && !allowCliAgentPublic) {
    throw new Error(
      "refusing cli-agent executor on non-loopback bind; pass --allow-cli-agent-public or bind to 127.0.0.1",
    );
  }

  // On loopback an empty issuer list only exposes this machine to itself. Once
  // the node is reachable, "any valid signature" means any stranger's session
  // state, so the operator names the issuers or accepts the risk out loud.
  if (!isLoopback(host) && allowedCheckpointIssuers.length === 0 && !allowOpenRehydrate) {
    throw new Error(
      "refusing to start beyond loopback with an open rehydrate door; pass --allowed-issuer <nodeId> (or MESH_ALLOWED_ISSUERS), or --allow-open-rehydrate to accept the risk",
    );
  }
  if (mdns && !wantsHttp) {
    throw new Error("--mdns advertises an http url; use --transport http or both");
  }
  // Nostr without a relay is a discovery feature with nowhere to speak, and
  // this project ships no default relay set for it to fall back on.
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
  /**
   * Teardown order, derived from construction order rather than restated. Every
   * path — bind failure, discovery failure, normal stop() — drains this same
   * stack, and every disposer runs exactly once even if an earlier one throws.
   * stop() previously awaited its closes sequentially with no allSettled, so a
   * rejecting discovery.close() stranded the HTTP listener and the SQLite
   * handle, and stopPromise then memoised that failure forever.
   */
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
    executors: [executor],
    trustProfile: "owned",
    ...(executor === "cli-agent" ? { toolExecuting: true } : {}),
  });

  // Signed self-report served at GET /v1/attestation. It proves which node id
  // is speaking, not what that node actually runs (ADR 0004).
  const ollamaModelDigest =
    executor === "ollama"
      ? await probeOllamaModelDigest({ baseUrl: ollamaUrl, model })
      : undefined;
  const attestation = createSoftwareAttestationProvider({
    identity,
    claims: {
      executor,
      transport,
      ...(ollamaModelDigest !== undefined
        ? { model: model, modelDigest: ollamaModelDigest }
        : executor === "ollama"
          ? { model }
          : {}),
    },
  });

  // Signed public profile served at GET /v1/profile: what this node says it
  // is, freshly stamped on every fetch so the expiry means something. The
  // fetcher's local policy still decides whether to believe any of it.
  const getProfile = () => {
    const capabilities = getCapabilities();
    return issueNodeProfile({
      identity,
      trustProfile: capabilities.trustProfile,
      executors: capabilities.executors,
      ...(executor === "ollama" ? { models: [model] } : {}),
    });
  };

  // The transports must exist before the node (which dials through them), so
  // the checkpoint hooks reach the node lazily.
  let node: InProcessNode;
  const exportCheckpoint = (sessionId: string) =>
    node.exportCheckpoint(asSessionId(sessionId));
  const rehydrateCheckpoint = (checkpoint: SessionCheckpoint) =>
    node.rehydrateCheckpoint(checkpoint);

  const checkpointExport = resolveCheckpointExport(
    host,
    checkpointToken,
    allowOpenCheckpoints,
  );
  // The same secret authenticates this node to a peer that guards its own.
  const peerCheckpointAuth =
    checkpointToken === undefined ? undefined : { token: checkpointToken };

  // Always built: it is also the dial path to http peers of a libp2p-only node.
  const httpTransport = createHttpPeerTransport({
    host,
    port,
    nodeId,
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
  // An operator who already named libp2p peers has already named somewhere to
  // start; --bootstrap exists for seeds that are not also work destinations.
  const dhtSeeds =
    bootstrapPeers.length > 0
      ? bootstrapPeers
      : peers.map((peer) => peer.baseUrl).filter(isLibp2pAddress);

  const libp2pTransport: Libp2pPeerTransport | null = wantsLibp2p
    ? createLibp2pPeerTransport({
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
  if (libp2pTransport !== null) disposers.push(() => libp2pTransport.close());

  node = createInProcessNode({
    identity,
    logger: logger.child({ nodeId: nodeId as string }),
    executor:
      executor === "ollama"
        ? createOllamaExecutor({ baseUrl: ollamaUrl, model })
        : executor === "cli-agent"
        ? createCliAgentExecutor({
            binary: cliAgentBinary,
            agent: normalizeCliAgentName(cliAgentAgent),
            workspaceRoot: cliAgentWorkspaceRoot ?? dataDir,
            timeoutSeconds: cliAgentTimeoutSeconds,
            ...(cliAgentAllowedEnv.length > 0
              ? { allowedEnv: cliAgentAllowedEnv }
              : {}),
          })
        : createFakeExecutor(),
    replayMemory: meshStore.replayMemory,
    sessionStore: meshStore.sessionStore,
    peers,
    ...(allowedCheckpointIssuers.length > 0
      ? { allowedCheckpointIssuers }
      : {}),
    ...(executor === "cli-agent"
      ? { toolExecutingExecutor: true, allowCliAgentPublic }
      : {}),
    dial: (peerUrl) => {
      if (!isLibp2pAddress(peerUrl)) return httpTransport.dial(peerUrl);
      return requireLibp2p(libp2pTransport, peerUrl).dial(toMultiaddr(peerUrl));
    },
    probe: healthProbe,
    // Forwarding nodes cache the worker's checkpoint and install it on the
    // next worker, so a failover continues the transcript, not just the calls.
    fetchPeerCheckpoint: (peerUrl, sessionId) =>
      isLibp2pAddress(peerUrl)
        ? fetchCheckpointLibp2p(
            requireLibp2p(libp2pTransport, peerUrl),
            toMultiaddr(peerUrl),
            sessionId,
            peerCheckpointAuth,
          )
        : fetchCheckpointHttp(peerUrl, sessionId, peerCheckpointAuth),
    pushPeerCheckpoint: (peerUrl, checkpoint) =>
      isLibp2pAddress(peerUrl)
        ? rehydrateCheckpointLibp2p(
            requireLibp2p(libp2pTransport, peerUrl),
            toMultiaddr(peerUrl),
            checkpoint,
          )
        : rehydrateCheckpointHttp(peerUrl, checkpoint),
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
    if (libp2pTransport !== null) {
      ({ baseUrl: libp2pUrl } = await libp2pTransport.listen(handle));
      if (httpBaseUrl === null) resolvedBaseUrl = libp2pUrl;
    }
  } catch (error) {
    await disposeAll().catch(() => undefined);
    throw error;
  }

  // Advertise via mDNS after binding so the real port is known.
  let discovery: Awaited<ReturnType<typeof createMdnsDiscovery>> | null = null;
  // Nostr announces whatever address this node actually bound — an http url or
  // a libp2p multiaddr — so it works for a node with no http listener at all.
  let nostrDiscovery: ReturnType<typeof createNostrDiscovery> | null = null;
  let nostrRelaysAccepted: string[] = [];
  try {
    if (mdns && httpBaseUrl !== null) {
      const boundPort = Number(new URL(httpBaseUrl).port);
      discovery = createMdnsDiscovery({
        nodeId: nodeId as string,
        port: boundPort,
        host: mdnsHost ?? host,
      });
      disposers.push(() => discovery!.close());
      await discovery.advertise();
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
    // A node only holds a relayed address because it asked for one with
    // --relay-peer, and it asked because its direct address is not somewhere
    // a stranger can dial. An announcement carrying the direct address would
    // publish a location the readers of that relay cannot reach.
    const relayed = (libp2pTransport?.multiaddrs() ?? []).find((address) =>
      address.includes("/p2p-circuit"),
    );
    nostrDiscovery = createNostrDiscovery({
      relays: nostrRelays,
      nodeId: nodeId as string,
      baseUrl: relayed ?? resolvedBaseUrl,
      identity,
    });
    disposers.push(() => nostrDiscovery!.close());
    try {
      nostrRelaysAccepted = await nostrDiscovery.advertise();
    } catch (error) {
      // No relay is a required dependency (invariant 1): a node whose relays
      // are all down keeps running on its static peers and mDNS.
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
          realNostrBrowse(nostrRelays, nodeId as string, resolvedBaseUrl),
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
      : { libp2pUrl, libp2pUrls: libp2pTransport!.multiaddrs() }),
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

function requireLibp2p(
  transport: Libp2pPeerTransport | null,
  peerUrl: string,
): Libp2pPeerTransport {
  if (transport === null) {
    throw new Error(`cannot dial ${peerUrl} without --transport libp2p|both`);
  }
  return transport;
}

function isIpv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

function realBrowse(nodeId: string): BrowsePeers {
  return async function* browse(signal: AbortSignal) {
    const discovery = createMdnsDiscovery({ nodeId, port: 0 });
    try {
      yield* discovery.browse(signal);
    } finally {
      await discovery.close();
    }
  };
}

/**
 * Reads mesh announcements off the operator's relays. Only announcements whose
 * node id re-derives from the key that signed them get this far — the adapter
 * drops the rest — so a relay cannot invent a peer under a known node id.
 */
function realNostrBrowse(
  relays: string[],
  nodeId: string,
  baseUrl: string,
): BrowsePeers {
  return async function* browse(signal: AbortSignal) {
    const discovery = createNostrDiscovery({ relays, nodeId, baseUrl });
    try {
      yield* discovery.browse(signal);
    } finally {
      await discovery.close();
    }
  };
}

/**
 * Appends discovered peers to `peers` in place, so the node picks them up on
 * the next request. Skips this node's own advertisement (which would make it
 * forward work to itself) and any address already configured statically.
 *
 * An advertisement is a claim anyone on the LAN — or anyone with a relay
 * connection — can make, and even a verified signature only proves which key
 * said it. So discovered peers join as `public` and never receive private work.
 * Promoting one to `owned` is an explicit `--peer` decision.
 */
async function mergeDiscoveredPeers(
  peers: Array<{ baseUrl: string; trustProfile: "owned" | "public" }>,
  options: {
    browse: BrowsePeers;
    timeoutMs: number;
    selfNodeId: string;
    selfBaseUrl: string;
  },
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    for await (const peer of options.browse(controller.signal)) {
      if (peer.nodeId === options.selfNodeId) continue;
      if (peer.baseUrl === options.selfBaseUrl) continue;
      if (peers.some((existing) => existing.baseUrl === peer.baseUrl)) continue;
      peers.push({ baseUrl: peer.baseUrl, trustProfile: "public" });
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
