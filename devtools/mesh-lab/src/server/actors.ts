import { fetchNodeProfile } from "mesh-client";
import {
  type ActorStatus,
  colorForId,
  type LabClientActor,
  type LabNodeActor,
  type LabPeerRef,
  type LabTransport,
} from "./events.js";
import { fetchJson, type ManagedClient, type ManagedNode } from "./state.js";

/** Liveness is a property of the peer, not of registry membership. */
export function peerRefsFor(nodes: Map<string, ManagedNode>, peerIds: string[]): LabPeerRef[] {
  return peerIds.map((peerId) => {
    const peer = nodes.get(peerId);
    return {
      labActorId: peerId,
      trustProfile: peer?.trustProfile ?? "owned",
      ...(peer?.running.nodeId !== undefined ? { nodeId: peer.running.nodeId } : {}),
      ...(peer?.running.baseUrl !== undefined ? { baseUrl: peer.running.baseUrl } : {}),
      healthy: peer?.isRunning === true,
    };
  });
}

type Json = Record<string, unknown> | null;

interface Probes {
  health: Json;
  stats: Json;
  capabilities: Json;
  attestation: Json;
  profile: Awaited<ReturnType<typeof fetchNodeProfile>> | null;
}

const isNumber = (value: unknown): value is number => typeof value === "number";
const isString = (value: unknown): value is string => typeof value === "string";

async function probe(baseUrl: string): Promise<Probes> {
  const [health, stats, capabilities, attestation] = await Promise.all([
    fetchJson(baseUrl, "/health"),
    fetchJson(baseUrl, "/v1/stats"),
    fetchJson(baseUrl, "/v1/capabilities"),
    fetchJson(baseUrl, "/v1/attestation"),
  ]);
  const profile = await fetchNodeProfile(baseUrl).catch(() => null);
  return { health, stats, capabilities, attestation, profile };
}

function asTransport(value: unknown): LabTransport {
  return value === "libp2p" || value === "both" ? value : "http";
}

/** The counters a node reports about itself, falling back to what the lab last knew. */
function runtimeFields(managed: ManagedNode, stats: Json) {
  const startedAtMs = isNumber(stats?.startedAtMs)
    ? stats.startedAtMs
    : (managed.actor.startedAtMs ?? managed.createdAtMs);
  return {
    startedAtMs,
    uptimeMs: Date.now() - startedAtMs,
    sessionCount: isNumber(stats?.sessionCount)
      ? stats.sessionCount
      : (managed.actor.sessionCount ?? 0),
    peerCount: isNumber(stats?.peerCount) ? stats.peerCount : managed.peers.length,
    transport: asTransport(stats?.transport),
  };
}

function claimedPlatform(attestation: Json): string | undefined {
  const claims = attestation?.claims;
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) return undefined;
  const platform = (claims as Record<string, unknown>).platform;
  return isString(platform) ? platform : undefined;
}

/** Fields that are only shown when the node actually reported them. */
function reportedFields(managed: ManagedNode, probes: Probes): Partial<LabNodeActor> {
  const { capabilities, profile, attestation } = probes;
  const { libp2pUrl, libp2pUrls } = managed.running;
  const fields = {
    protocol: isString(capabilities?.protocol) ? capabilities.protocol : profile?.protocol,
    toolExecuting:
      typeof capabilities?.toolExecuting === "boolean" ? capabilities.toolExecuting : undefined,
    publicKey: profile?.publicKey,
    models: profile?.models,
    issuedAtMs: profile?.issuedAtMs,
    expiresAtMs: profile?.expiresAtMs,
    libp2pUrl,
    libp2pUrls: libp2pUrls === undefined ? undefined : [...libp2pUrls],
    attestationPlatform: claimedPlatform(attestation),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function nodeStatus(health: Json): ActorStatus {
  return health?.ok === true || health?.nodeId !== undefined ? "up" : "down";
}

/** Probes a running node and returns the actor payload describing it. */
export async function probeNodeActor(
  managed: ManagedNode,
  nodes: Map<string, ManagedNode>,
): Promise<LabNodeActor> {
  const baseUrl = managed.running.baseUrl;
  const probes = await probe(baseUrl);
  const { capabilities, profile } = probes;

  return {
    id: managed.actor.id,
    role: "node",
    label: managed.actor.label,
    color: managed.actor.color,
    status: nodeStatus(probes.health),
    createdAtMs: managed.createdAtMs,
    baseUrl,
    dataDir: managed.dataDir,
    nodeId: managed.running.nodeId,
    trustProfile: managed.trustProfile,
    executor: managed.executor,
    peerIds: [...managed.peers],
    peers: peerRefsFor(nodes, managed.peers),
    restartCount: managed.restartCount,
    inferenceActorId: managed.inferenceActorId,
    ...runtimeFields(managed, probes.stats),
    executors: Array.isArray(capabilities?.executors)
      ? (capabilities.executors as string[])
      : (profile?.executors ?? [managed.executor]),
    profileVerified: profile !== null,
    attestationPresent: probes.attestation !== null,
    ...reportedFields(managed, probes),
  };
}

const OPTIONAL_CLIENT_FIELDS = [
  "lastRequestId",
  "lastLatencyMs",
  "lastStage",
  "lastError",
  "lastPromptPreview",
  "lastReplyPreview",
] as const;

export function buildClientActor(
  managed: ManagedClient,
  nodes: Map<string, ManagedNode>,
): LabClientActor {
  const gateway = nodes.get(managed.gatewayId);
  const reported = Object.fromEntries(
    OPTIONAL_CLIENT_FIELDS.filter((key) => managed[key] !== undefined).map((key) => [
      key,
      managed[key],
    ]),
  );
  return {
    id: managed.actor.id,
    role: "client",
    label: managed.actor.label,
    color: managed.actor.color,
    status: "up",
    createdAtMs: managed.createdAtMs,
    gatewayId: managed.gatewayId,
    sessionId: managed.sessionId,
    messageCount: managed.messageCount,
    turnCount: managed.turnCount,
    ...reported,
    ...(gateway
      ? {
          gatewayNodeId: gateway.running.nodeId,
          gatewayBaseUrl: gateway.running.baseUrl,
          gatewayLabel: gateway.actor.label,
        }
      : {}),
  };
}

interface NewNode {
  id: string;
  label: string;
  createdAtMs: number;
  running: ManagedNode["running"];
  dataDir: string;
  trustProfile: NonNullable<LabNodeActor["trustProfile"]>;
  executor: ManagedNode["executor"];
  peerIds: string[];
  peers: LabPeerRef[];
  inferenceActorId: string;
}

/** What is known about a node before it has been probed. */
export function newNodeActor(node: NewNode): LabNodeActor {
  const { running, createdAtMs, executor, peerIds } = node;
  return {
    id: node.id,
    role: "node",
    label: node.label,
    color: colorForId(node.id),
    status: "up",
    createdAtMs,
    baseUrl: running.baseUrl,
    nodeId: running.nodeId,
    trustProfile: node.trustProfile,
    executor,
    peerIds,
    peers: node.peers,
    dataDir: node.dataDir,
    restartCount: 0,
    inferenceActorId: node.inferenceActorId,
    transport: "http",
    startedAtMs: createdAtMs,
    uptimeMs: 0,
    sessionCount: 0,
    peerCount: peerIds.length,
    executors: [executor],
  };
}
