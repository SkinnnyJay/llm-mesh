/** Shared lab wire types — imported by server and web (do not duplicate). */

export type ActorRole = "client" | "node" | "inference";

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
  trustProfile: "owned" | "public";
  healthy?: boolean;
};

/** Shared actor payload for topology + detail panel. */
export type LabActor = {
  id: string;
  role: ActorRole;
  label: string;
  color: string;
  status: "up" | "down";
  createdAtMs: number;

  baseUrl?: string;
  libp2pUrl?: string;
  libp2pUrls?: string[];
  dataDir?: string;
  nodeId?: string;
  publicKey?: string;
  trustProfile?: "owned" | "public";
  executor?: "fake" | "ollama" | "cli-agent";
  executors?: string[];
  models?: string[];
  protocol?: string;
  toolExecuting?: boolean;
  transport?: "http" | "libp2p" | "both";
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
