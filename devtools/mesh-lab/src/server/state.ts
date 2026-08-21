/** What the supervisor holds for each thing it supervises, and how it probes a node. */
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";
import type { RunningNode } from "mesh-node";
import type {
  LabClientActor,
  LabInferenceActor,
  LabNodeActor,
  LabExecutor,
  TrustProfile,
  WireStage,
} from "./events.js";

export type ManagedNode = {
  actor: LabNodeActor;
  running: RunningNode;
  dataDir: string;
  peers: string[];
  trustProfile: TrustProfile;
  executor: LabExecutor;
  createdAtMs: number;
  restartCount: number;
  isRunning: boolean;
  inferenceActorId: string;
};

export type ManagedClient = {
  actor: LabClientActor;
  gatewayId: string;
  sessionId: string;
  createdAtMs: number;
  messageCount: number;
  turnCount: number;
  lastRequestId?: string;
  lastLatencyMs?: number;
  lastStage?: WireStage;
  lastError?: string;
  lastPromptPreview?: string;
  lastReplyPreview?: string;
};

export type ManagedInference = {
  actor: LabInferenceActor;
  nodeId: string;
};

export async function fetchJson(
  baseUrl: string,
  route: string,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchWithTimeout(`${baseUrl.replace(/\/$/, "")}${route}`);
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return (await readJsonWithLimit(res)) as Record<string, unknown>;
  } catch {
    return null;
  }
}
