/** Shared lab wire types — imported by server and web (do not duplicate). */

export type ActorRole = "client" | "node" | "inference";

/**
 * Mirrors the mesh's own trust profile. Declared here rather than imported so
 * an off-by-default devtool does not put a package edge on @mesh/protocol for
 * a two-value union; the lists are `as const` so the HTTP boundary can build
 * its Zod enums from the same source as the types.
 */
export const TRUST_PROFILES = ["owned", "public"] as const;
export type TrustProfile = (typeof TRUST_PROFILES)[number];

/** Whether the lab believes an actor is currently running. */
export const ACTOR_STATUSES = ["up", "down"] as const;
export type ActorStatus = (typeof ACTOR_STATUSES)[number];

/** Executors the lab is able to start. Narrower than what mesh-node supports. */
export const LAB_EXECUTORS = ["fake", "ollama"] as const;
export type LabExecutor = (typeof LAB_EXECUTORS)[number];

/** Executors a node may report, including ones the lab cannot start itself. */
export type ReportedExecutor = "fake" | "ollama" | "cli-agent";

/** Transports a node may report binding. */
export type LabTransport = "http" | "libp2p" | "both";

export type WireStage =
  | "handshake"
  | "admit"
  | "deny"
  | "forward"
  | "stream"
  | "checkpoint"
  | "failover";

export type LabEvent =
  | {
      kind: "actor.up" | "actor.down";
      actorId: string;
      role: ActorRole;
      at: number;
      label?: string;
    }
  | {
      kind: "wire";
      from: string;
      to: string;
      stage: WireStage;
      requestId: string;
      preview?: string;
      at: number;
    }
  | { kind: "hello"; at: number };

export type LabPeerRef = {
  labActorId: string;
  nodeId?: string;
  baseUrl?: string;
  trustProfile: TrustProfile;
  healthy?: boolean;
};

/** What every actor has, whatever it is. */
type LabActorCommon = {
  id: string;
  label: string;
  color: string;
  status: ActorStatus;
  createdAtMs: number;
};

/** A mesh node the lab supervises. */
export type LabNodeActor = LabActorCommon & {
  role: "node";
  baseUrl?: string;
  libp2pUrl?: string;
  libp2pUrls?: string[];
  dataDir?: string;
  nodeId?: string;
  publicKey?: string;
  trustProfile?: TrustProfile;
  executor?: ReportedExecutor;
  executors?: string[];
  models?: string[];
  protocol?: string;
  toolExecuting?: boolean;
  transport?: LabTransport;
  startedAtMs?: number;
  uptimeMs?: number;
  sessionCount?: number;
  peerCount?: number;
  peerIds?: string[];
  peers?: LabPeerRef[];
  issuedAtMs?: number;
  expiresAtMs?: number;
  profileVerified?: boolean;
  attestationPresent?: boolean;
  attestationPlatform?: string;
  restartCount?: number;
  inferenceActorId?: string;
};

/**
 * A lab client driving one session against a gateway node.
 *
 * The two preview fields are the only prompt-bearing values in the payload,
 * and they live here and nowhere else. On the flat type they could be attached
 * to any actor, which is a shape invariant 9 should not permit.
 */
export type LabClientActor = LabActorCommon & {
  role: "client";
  gatewayId?: string;
  gatewayNodeId?: string;
  gatewayBaseUrl?: string;
  gatewayLabel?: string;
  sessionId?: string;
  turnCount?: number;
  messageCount?: number;
  lastRequestId?: string;
  lastLatencyMs?: number;
  lastStage?: WireStage;
  lastError?: string;
  lastPromptPreview?: string;
  lastReplyPreview?: string;
};

/** The executor behind a node, drawn as its own actor. */
export type LabInferenceActor = LabActorCommon & {
  role: "inference";
  executor?: ReportedExecutor;
};

/**
 * Actor payload for topology + detail panel.
 *
 * A union on `role` rather than one flat type with 39 optional fields whose
 * node half and client half never co-occur. Consumers already dispatch on
 * `role`; now the dispatch narrows, so reading a node field off a client is a
 * compile error instead of `undefined`.
 */
export type LabActor = LabNodeActor | LabClientActor | LabInferenceActor;

export type LabLink = {
  id: string;
  from: string;
  to: string;
  kind: "peer" | "client" | "inference";
};

export type Topology = {
  actors: LabActor[];
  links: LabLink[];
};

/** Local-only collaboration sources demonstrated by the Mesh Lab. */
export type WorkflowSource = "jira" | "slack";

export type WorkflowScenario = {
  id: string;
  source: WorkflowSource;
  sensitivity: "private" | "public";
  message: string;
  /** Bounded content shown only by the explicitly local Lab UI. */
  preview: string;
};

export type WorkflowResult = {
  workflowId: string;
  source: WorkflowSource;
  sensitivity: WorkflowScenario["sensitivity"];
  status: "completed" | "rejected";
  sessionId: string;
  requestId?: string;
  preview?: string;
  reason?: string;
};

let nextWorkflowSequence = 1;

/** Constructs a local Lab scenario; runtime routing stays in node-core policy. */
export function createWorkflowScenario(input: {
  source: WorkflowSource;
  sensitivity: WorkflowScenario["sensitivity"];
  message: string;
}): WorkflowScenario {
  const message = input.message.trim();
  if (message.length === 0) {
    throw new Error("workflow message must not be empty");
  }
  return {
    id: `workflow_${nextWorkflowSequence++}`,
    source: input.source,
    sensitivity: input.sensitivity,
    message,
    preview: previewText(message),
  };
}

/** Stable HSL color from an id (server + client share one implementation). */
export function colorForId(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  const hue = hash % 360;
  return `hsl(${hue} 72% 58%)`;
}

export function previewText(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
