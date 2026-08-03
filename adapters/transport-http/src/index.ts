import type {
  AttestationEvidence,
  CheckpointExportPolicy,
  NodeCapabilities,
  PeerConnection,
  PeerTransport,
  SignedNodeProfile,
} from "@mesh/protocol";
import {
  createHttpPeerConnection,
  fetchCapabilities,
  fetchCheckpointHttp,
  fetchWithTimeout,
  readJsonWithLimit,
  readResponseBytesWithLimit,
  rehydrateCheckpointHttp,
} from "./client.js";
import { startHttpServer, type CheckpointHooks, type HttpServer } from "./server.js";

export type { CheckpointHooks } from "./server.js";
export {
  fetchCapabilities,
  fetchCheckpointHttp,
  fetchWithTimeout,
  readJsonWithLimit,
  readResponseBytesWithLimit,
  rehydrateCheckpointHttp,
};

export interface HttpPeerTransportOptions extends CheckpointHooks {
  host?: string;
  port?: number;
  nodeId?: string;
  getCapabilities?: () => NodeCapabilities | Promise<NodeCapabilities>;
  getStats?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  getAttestation?: () => AttestationEvidence | Promise<AttestationEvidence>;
  /** Issues challenge-bound evidence for POST /v1/attestation. */
  issueAttestation?: (challenge: string) => AttestationEvidence | Promise<AttestationEvidence>;
  getProfile?: () => SignedNodeProfile | Promise<SignedNodeProfile>;
  /** Guards GET /v1/sessions/:sessionId/checkpoint. Open when omitted. */
  checkpointExport?: CheckpointExportPolicy;
  /** Maximum simultaneous inbound execute handlers. Defaults to 32. */
  maxConcurrentExecutions?: number;
  /** Inbound and outbound execution deadline in milliseconds. Defaults to two minutes. */
  executionTimeoutMs?: number;
  https?: { cert: Buffer | string; key: Buffer | string };
}

export function createHttpPeerTransport(
  options: HttpPeerTransportOptions = {},
): PeerTransport {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const connections: PeerConnection[] = [];
  let server: HttpServer | null = null;

  return {
    async listen(handler) {
      if (server !== null) {
        throw new Error("http transport: listen() already called");
      }
      server = await startHttpServer(handler, {
        host,
        port,
        ...(options.nodeId !== undefined ? { nodeId: options.nodeId } : {}),
        ...(options.getCapabilities !== undefined
          ? { getCapabilities: options.getCapabilities }
          : {}),
        ...(options.getStats !== undefined ? { getStats: options.getStats } : {}),
        ...(options.getAttestation !== undefined
          ? { getAttestation: options.getAttestation }
          : {}),
        ...(options.issueAttestation !== undefined
          ? { issueAttestation: options.issueAttestation }
          : {}),
        ...(options.getProfile !== undefined
          ? { getProfile: options.getProfile }
          : {}),
        ...(options.checkpointExport !== undefined
          ? { checkpointExport: options.checkpointExport }
          : {}),
        ...(options.maxConcurrentExecutions !== undefined
          ? { maxConcurrentExecutions: options.maxConcurrentExecutions }
          : {}),
        ...(options.executionTimeoutMs !== undefined
          ? { executionTimeoutMs: options.executionTimeoutMs }
          : {}),
        ...(options.https !== undefined ? { https: options.https } : {}),
        checkpoints: {
          ...(options.exportCheckpoint !== undefined
            ? { exportCheckpoint: options.exportCheckpoint }
            : {}),
          ...(options.rehydrateCheckpoint !== undefined
            ? { rehydrateCheckpoint: options.rehydrateCheckpoint }
            : {}),
        },
      });
      return { baseUrl: server.baseUrl };
    },

    async dial(baseUrl) {
      const connection = createHttpPeerConnection(baseUrl, options.executionTimeoutMs);
      connections.push(connection);
      return connection;
    },

    async close() {
      while (connections.length > 0) {
        await connections.pop()!.close();
      }
      await server?.close();
      server = null;
    },
  };
}
