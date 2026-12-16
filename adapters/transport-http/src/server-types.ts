import type { PublicMeshError, Result } from "@mesh/domain";
import type {
  AttestationEvidence,
  CheckpointExportPolicy,
  CheckpointPushProof,
  NodeCapabilities,
  SessionCheckpoint,
  SignedGrant,
  SignedNodeProfile,
} from "@mesh/protocol";
import type { ConnectionLimits } from "./connection-limits.js";

/**
 * Optional node callbacks that back the checkpoint routes. Omitting one leaves
 * its route unregistered, so a transport without a node answers 404.
 */
export interface CheckpointHooks {
  exportCheckpoint?: (
    sessionId: string,
  ) => SessionCheckpoint | null | Promise<SessionCheckpoint | null>;
  rehydrateCheckpoint?: (
    checkpoint: SessionCheckpoint,
    proof?: CheckpointPushProof,
    grant?: SignedGrant,
  ) => Promise<Result<void, PublicMeshError>>;
}

export interface HttpServer {
  readonly baseUrl: string;
  close(): Promise<void>;
}

/**
 * Optional node-backed routes. Declared once and shared with the transport's
 * public options, so forwarding is a spread rather than a hand-written mapping
 * that can silently drop a field — omitting `checkpointExport`, for instance,
 * turns a token-guarded export route open.
 */
export interface NodeRouteHooks extends CheckpointHooks, ConnectionLimits {
  nodeId?: string;
  getCapabilities?: () => NodeCapabilities | Promise<NodeCapabilities>;
  getStats?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  getAttestation?: () => AttestationEvidence | Promise<AttestationEvidence>;
  /**
   * Called by POST /v1/attestation with the caller-supplied challenge.
   * Issues evidence with the challenge bound into the signature.
   * When omitted, POST /v1/attestation returns 404.
   */
  issueAttestation?: (challenge: string) => AttestationEvidence | Promise<AttestationEvidence>;
  getProfile?: () => SignedNodeProfile | Promise<SignedNodeProfile>;
  /** Guards the export route. Open when omitted. */
  checkpointExport?: CheckpointExportPolicy;
  /** Maximum simultaneous `/v1/execute` handlers. Defaults to 32. */
  maxConcurrentExecutions?: number;
  /** Wall-clock budget for one `/v1/execute` handler. Defaults to two minutes. */
  executionTimeoutMs?: number;
  /** Time a client has to finish sending its request. Defaults to ten seconds. */
  requestTimeoutMs?: number;
  https?: { cert: Buffer | string; key: Buffer | string };
}
