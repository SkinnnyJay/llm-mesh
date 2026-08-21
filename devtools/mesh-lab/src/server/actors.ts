/** Building an actor payload from what the supervisor knows plus a live probe. */
import { fetchNodeProfile } from "mesh-client";
import {
  type LabClientActor,
  type LabNodeActor,
  type ActorStatus,
  type LabPeerRef,
  type LabTransport,
} from "./events.js";
import { fetchJson, type ManagedClient, type ManagedNode } from "./state.js";

/** Liveness is a property of the peer, not of registry membership. */
export function peerRefsFor(
  nodes: Map<string, ManagedNode>,
  peerIds: string[],
): LabPeerRef[] {
  return peerIds.map((peerId) => {
    const peer = nodes.get(peerId);
    return {
      labActorId: peerId,
      trustProfile: peer?.trustProfile ?? "owned",
      ...(peer?.running.nodeId !== undefined
        ? { nodeId: peer.running.nodeId }
        : {}),
      ...(peer?.running.baseUrl !== undefined
        ? { baseUrl: peer.running.baseUrl }
        : {}),
      // Liveness is a property of the peer, not of registry membership: a
      // node whose restart failed stays in `nodes` with isRunning false and
      // actor.status "down".
      healthy: peer?.isRunning === true,
    };
  });
}

/** Probes a running node and returns the actor payload describing it. */
export async function probeNodeActor(
  managed: ManagedNode,
  nodes: Map<string, ManagedNode>,
): Promise<LabNodeActor> {
  const baseUrl = managed.running.baseUrl;
  const now = Date.now();
  const [health, stats, capabilities, attestation] = await Promise.all([
    fetchJson(baseUrl, "/health"),
    fetchJson(baseUrl, "/v1/stats"),
    fetchJson(baseUrl, "/v1/capabilities"),
    fetchJson(baseUrl, "/v1/attestation"),
  ]);

  let profileVerified = false;
  let publicKey: string | undefined;
  let issuedAtMs: number | undefined;
  let expiresAtMs: number | undefined;
  let models: string[] | undefined;
  let profileExecutors: string[] | undefined;
  let protocol: string | undefined;

  try {
    const profile = await fetchNodeProfile(baseUrl);
    profileVerified = true;
    publicKey = profile.publicKey;
    issuedAtMs = profile.issuedAtMs;
    expiresAtMs = profile.expiresAtMs;
    models = profile.models;
    profileExecutors = profile.executors;
    protocol = profile.protocol;
  } catch {
    profileVerified = false;
  }

  const startedAtMs =
    typeof stats?.["startedAtMs"] === "number"
      ? (stats["startedAtMs"] as number)
      : (managed.actor.startedAtMs ?? managed.createdAtMs);

  const status: ActorStatus =
    health?.["ok"] === true || health?.["nodeId"] !== undefined ? "up" : "down";

  const next: LabNodeActor = {
    id: managed.actor.id,
    role: "node",
    label: managed.actor.label,
    color: managed.actor.color,
    status,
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
    startedAtMs,
    uptimeMs: now - startedAtMs,
    sessionCount:
      typeof stats?.["sessionCount"] === "number"
        ? (stats["sessionCount"] as number)
        : (managed.actor.sessionCount ?? 0),
    peerCount:
      typeof stats?.["peerCount"] === "number"
        ? (stats["peerCount"] as number)
        : managed.peers.length,
    transport:
      stats?.["transport"] === "http" ||
      stats?.["transport"] === "libp2p" ||
      stats?.["transport"] === "both"
        ? (stats["transport"] as LabTransport)
        : "http",
    executors: Array.isArray(capabilities?.["executors"])
      ? (capabilities["executors"] as string[])
      : (profileExecutors ?? [managed.executor]),
    profileVerified,
    attestationPresent: attestation !== null,
  };

  const protocolValue =
    typeof capabilities?.["protocol"] === "string"
      ? (capabilities["protocol"] as string)
      : protocol;
  if (protocolValue !== undefined) next.protocol = protocolValue;
  if (typeof capabilities?.["toolExecuting"] === "boolean") {
    next.toolExecuting = capabilities["toolExecuting"] as boolean;
  }
  if (publicKey !== undefined) next.publicKey = publicKey;
  if (models !== undefined) next.models = models;
  if (issuedAtMs !== undefined) next.issuedAtMs = issuedAtMs;
  if (expiresAtMs !== undefined) next.expiresAtMs = expiresAtMs;
  if (managed.running.libp2pUrl !== undefined) {
    next.libp2pUrl = managed.running.libp2pUrl;
  }
  if (managed.running.libp2pUrls !== undefined) {
    next.libp2pUrls = [...managed.running.libp2pUrls];
  }
  const claims = attestation?.["claims"];
  if (claims && typeof claims === "object" && !Array.isArray(claims)) {
    const platform = (claims as Record<string, unknown>)["platform"];
    if (typeof platform === "string") next.attestationPlatform = platform;
  }

  return next;
}

export function buildClientActor(
  managed: ManagedClient,
  nodes: Map<string, ManagedNode>,
): LabClientActor {
  const gateway = nodes.get(managed.gatewayId);
  const next: LabClientActor = {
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
  };
  if (managed.lastRequestId !== undefined) {
    next.lastRequestId = managed.lastRequestId;
  }
  if (managed.lastLatencyMs !== undefined) {
    next.lastLatencyMs = managed.lastLatencyMs;
  }
  if (managed.lastStage !== undefined) {
    next.lastStage = managed.lastStage;
  }
  if (managed.lastError !== undefined) {
    next.lastError = managed.lastError;
  }
  if (managed.lastPromptPreview !== undefined) {
    next.lastPromptPreview = managed.lastPromptPreview;
  }
  if (managed.lastReplyPreview !== undefined) {
    next.lastReplyPreview = managed.lastReplyPreview;
  }
  if (gateway) {
    next.gatewayNodeId = gateway.running.nodeId;
    next.gatewayBaseUrl = gateway.running.baseUrl;
    next.gatewayLabel = gateway.actor.label;
  }
  return next;
}
