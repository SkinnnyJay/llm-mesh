import type { Libp2p } from "@libp2p/interface";
import { MeshErrorCode } from "@mesh/domain";
import { decideCheckpointExport, type IncomingExecuteHandler } from "@mesh/protocol";
import { errorFrame, notFound, type ServeLimits, serveRequest, serveStream } from "./serve.js";
import {
  DEFAULT_EXECUTION_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_EXECUTIONS,
  DEFAULT_REQUEST_READ_TIMEOUT_MS,
  type Libp2pPeerTransportOptions,
  MAX_INBOUND_EXECUTE_STREAMS,
  OVER_RELAY,
} from "./types.js";
import {
  CAPABILITIES_PROTOCOL,
  CHECKPOINT_GET_PROTOCOL,
  CHECKPOINT_REHYDRATE_PROTOCOL,
  CheckpointGetRequestSchema,
  CheckpointRehydrateRequestSchema,
  EXECUTE_PROTOCOL,
} from "./wire.js";

async function answerCapabilities(options: Libp2pPeerTransportOptions) {
  if (options.getCapabilities === undefined) {
    return notFound("node does not publish capabilities");
  }
  return { capabilities: await options.getCapabilities() };
}

async function answerCheckpointGet(options: Libp2pPeerTransportOptions, raw: unknown) {
  const request = CheckpointGetRequestSchema.safeParse(raw);
  if (!request.success) {
    return errorFrame(MeshErrorCode.SchemaInvalid, "invalid checkpoint request");
  }
  const decision = decideCheckpointExport(options.checkpointExport, request.data.auth);
  if (decision !== "allow") {
    return errorFrame(
      MeshErrorCode.PolicyDeny,
      decision === "closed"
        ? "checkpoint export is disabled on this node"
        : "checkpoint export requires a shared secret",
    );
  }
  const checkpoint = await options.exportCheckpoint?.(request.data.sessionId);
  return checkpoint == null ? notFound("no checkpoint for session") : { checkpoint };
}

async function answerRehydrate(options: Libp2pPeerTransportOptions, raw: unknown) {
  if (options.rehydrateCheckpoint === undefined) {
    return notFound("node does not accept checkpoints");
  }
  const request = CheckpointRehydrateRequestSchema.safeParse(raw);
  if (!request.success) {
    return errorFrame(MeshErrorCode.SchemaInvalid, "checkpoint failed schema validation");
  }
  const result = await options.rehydrateCheckpoint(
    request.data.checkpoint,
    request.data.proof,
    request.data.grant,
  );
  return result.ok ? { ok: true } : { error: result.error };
}

export async function registerProtocolHandlers(
  libp2p: Libp2p,
  options: Libp2pPeerTransportOptions,
  handler: IncomingExecuteHandler,
): Promise<void> {
  const limits: ServeLimits = {
    executionTimeoutMs: options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS,
    requestReadTimeoutMs: options.requestReadTimeoutMs ?? DEFAULT_REQUEST_READ_TIMEOUT_MS,
    maxConcurrentExecutions: options.maxConcurrentExecutions ?? DEFAULT_MAX_CONCURRENT_EXECUTIONS,
    active: { count: 0 },
  };
  await libp2p.handle(
    EXECUTE_PROTOCOL,
    (stream) => {
      void serveStream(stream, handler, limits);
    },
    {
      ...OVER_RELAY,
      maxInboundStreams: options.maxInboundExecuteStreams ?? MAX_INBOUND_EXECUTE_STREAMS,
    },
  );
  await libp2p.handle(
    CAPABILITIES_PROTOCOL,
    (stream) => {
      void serveRequest(stream, () => answerCapabilities(options), limits.requestReadTimeoutMs);
    },
    OVER_RELAY,
  );
  await libp2p.handle(
    CHECKPOINT_GET_PROTOCOL,
    (stream) => {
      void serveRequest(
        stream,
        (raw) => answerCheckpointGet(options, raw),
        limits.requestReadTimeoutMs,
      );
    },
    OVER_RELAY,
  );
  await libp2p.handle(
    CHECKPOINT_REHYDRATE_PROTOCOL,
    (stream) => {
      void serveRequest(
        stream,
        (raw) => answerRehydrate(options, raw),
        limits.requestReadTimeoutMs,
      );
    },
    OVER_RELAY,
  );
}
