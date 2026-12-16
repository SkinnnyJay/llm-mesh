import { fastifySSE, type SSEMessage } from "@fastify/sse";
import {
  HttpStatus,
  MeshErrorCode,
  MS_PER_SECOND,
  type PublicMeshError,
  type Result,
} from "@mesh/domain";
import {
  type AttestationEvidence,
  type CheckpointExportPolicy,
  type CheckpointPushProof,
  CheckpointPushProofSchema,
  decideCheckpointExport,
  EnvelopeSchema,
  type ExecutionEvent,
  type IncomingExecuteHandler,
  MAX_CHALLENGE_CHARS,
  type NodeCapabilities,
  parseBearerToken,
  type SessionCheckpoint,
  SessionCheckpointSchema,
  type SignedGrant,
  SignedGrantSchema,
  type SignedNodeProfile,
} from "@mesh/protocol";
import Fastify from "fastify";
import { z } from "zod";
import {
  type ConnectionLimits,
  resolveConnectionLimits,
  trackConnections,
} from "./connection-limits.js";

const MIN_CONNECTION_CHECK_MS = 50;
const CHECKS_PER_TIMEOUT = 4;

const BODY_LIMIT_BYTES = 1_048_576;
const DEFAULT_MAX_CONCURRENT_EXECUTIONS = 32;
const DEFAULT_EXECUTION_TIMEOUT_MS = 120_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

const AttestationChallengeBodySchema = z
  .object({ challenge: z.string().min(1).max(MAX_CHALLENGE_CHARS) })
  .strict();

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

export async function startHttpServer(
  handler: IncomingExecuteHandler,
  options: NodeRouteHooks & { host: string; port: number },
): Promise<HttpServer> {
  const connectionLimits = resolveConnectionLimits(options);
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
    throw new TypeError("requestTimeoutMs must be a positive integer");
  }
  const slowClientLimits = {
    headersTimeout: requestTimeoutMs,
    connectionsCheckingInterval: Math.max(
      MIN_CONNECTION_CHECK_MS,
      Math.min(MS_PER_SECOND, Math.floor(requestTimeoutMs / CHECKS_PER_TIMEOUT)),
    ),
  };
  const app = Fastify({
    bodyLimit: BODY_LIMIT_BYTES,
    requestTimeout: requestTimeoutMs,
    ...(options.https !== undefined
      ? { https: { ...options.https, ...slowClientLimits } }
      : { http: slowClientLimits }),
  });
  const connections = trackConnections(app.server, connectionLimits);
  await app.register(fastifySSE);
  const maxConcurrentExecutions =
    options.maxConcurrentExecutions ?? DEFAULT_MAX_CONCURRENT_EXECUTIONS;
  const executionTimeoutMs = options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
  if (!Number.isInteger(maxConcurrentExecutions) || maxConcurrentExecutions < 1) {
    throw new TypeError("maxConcurrentExecutions must be a positive integer");
  }
  if (!Number.isInteger(executionTimeoutMs) || executionTimeoutMs < 1) {
    throw new TypeError("executionTimeoutMs must be a positive integer");
  }
  let activeExecutions = 0;

  const nodeId = options.nodeId ?? "unknown";
  app.get("/health", async () => ({ ok: true, nodeId }));

  if (options.getCapabilities !== undefined) {
    const getCapabilities = options.getCapabilities;
    app.get("/v1/capabilities", async () => getCapabilities());
  }

  if (options.getStats !== undefined) {
    const getStats = options.getStats;
    app.get("/v1/stats", async () => getStats());
  }

  if (options.getAttestation !== undefined) {
    const getAttestation = options.getAttestation;
    app.get("/v1/attestation", async () => getAttestation());
  }

  if (options.issueAttestation !== undefined) {
    const issueAttestation = options.issueAttestation;
    app.post("/v1/attestation", async (request, reply) => {
      const parsed = AttestationChallengeBodySchema.safeParse(request.body);
      if (!parsed.success) {
        await reply.code(HttpStatus.BadRequest).send({
          error: {
            code: MeshErrorCode.SchemaInvalid,
            message: "body must be { challenge: string (1–256 chars) }",
          },
        });
        return;
      }
      const evidence = await issueAttestation(parsed.data.challenge);
      await reply.code(HttpStatus.Ok).send(evidence);
    });
  }

  if (options.getProfile !== undefined) {
    const getProfile = options.getProfile;
    app.get("/v1/profile", async () => getProfile());
  }

  const exportCheckpoint = options.exportCheckpoint;
  if (exportCheckpoint !== undefined) {
    app.get<{ Params: { sessionId: string } }>(
      "/v1/sessions/:sessionId/checkpoint",
      async (request, reply) => {
        const decision = decideCheckpointExport(
          options.checkpointExport,
          parseBearerToken(request.headers.authorization),
        );
        if (decision !== "allow") {
          await reply
            .code(decision === "closed" ? HttpStatus.Forbidden : HttpStatus.Unauthorized)
            .send({
              error: {
                code: MeshErrorCode.PolicyDeny,
                message:
                  decision === "closed"
                    ? "checkpoint export is disabled on this node"
                    : "checkpoint export requires a bearer token",
              },
            });
          return;
        }

        const checkpoint = await exportCheckpoint(request.params.sessionId);
        if (checkpoint === null) {
          await reply.code(HttpStatus.NotFound).send({
            error: {
              code: MeshErrorCode.NotFound,
              message: "no checkpoint for session",
            },
          });
          return;
        }
        await reply.code(HttpStatus.Ok).send(checkpoint);
      },
    );
  }

  const RehydrateRequestSchema = z.union([
    z
      .object({
        checkpoint: SessionCheckpointSchema,
        proof: CheckpointPushProofSchema.optional(),
        grant: SignedGrantSchema.optional(),
      })
      .strict(),
    SessionCheckpointSchema.transform((checkpoint) => ({
      checkpoint,
      proof: undefined,
      grant: undefined,
    })),
  ]);

  const rehydrateCheckpoint = options.rehydrateCheckpoint;
  if (rehydrateCheckpoint !== undefined) {
    app.post("/v1/sessions/rehydrate", async (request, reply) => {
      const parsed = RehydrateRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        await reply.code(HttpStatus.BadRequest).send({
          error: {
            code: MeshErrorCode.SchemaInvalid,
            message: "checkpoint failed schema validation",
          },
        });
        return;
      }

      const { checkpoint, proof, grant } = parsed.data;
      const result = await rehydrateCheckpoint(checkpoint, proof, grant);
      if (!result.ok) {
        await reply.code(HttpStatus.BadRequest).send({ error: result.error });
        return;
      }
      await reply.code(HttpStatus.Ok).send({ ok: true });
    });
  }

  app.post("/v1/execute", { sse: { kind: "manual", heartbeat: false } }, async (request, reply) => {
    const envelope = EnvelopeSchema.safeParse(request.body);
    if (!envelope.success) {
      await reply.code(HttpStatus.BadRequest).send({
        error: {
          code: MeshErrorCode.SchemaInvalid,
          message: "envelope failed schema validation",
        },
      });
      return;
    }

    if (activeExecutions >= maxConcurrentExecutions) {
      await reply.code(HttpStatus.ServiceUnavailable).send({
        error: {
          code: MeshErrorCode.ResourceExceeded,
          message: "node execution capacity is exhausted",
        },
      });
      return;
    }

    const controller = new AbortController();
    const abortOnClose = () => controller.abort();
    reply.raw.on("close", abortOnClose);
    const timer = setTimeout(() => controller.abort(), executionTimeoutMs);
    const resumeFromSequence = parseSequence(reply.sse.lastEventId);
    activeExecutions += 1;
    try {
      await reply.sse.send(
        toSseMessages(
          handler(envelope.data, {
            signal: controller.signal,
            ...(resumeFromSequence === undefined ? {} : { resumeFromSequence }),
          }),
        ),
      );
    } finally {
      activeExecutions -= 1;
      clearTimeout(timer);
      reply.raw.off("close", abortOnClose);
    }
  });

  const baseUrl = await app.listen({ host: options.host, port: options.port });

  return {
    baseUrl,
    async close() {
      connections.destroyUnanswered();
      await app.close();
    },
  };
}

async function* toSseMessages(events: AsyncIterable<ExecutionEvent>): AsyncIterable<SSEMessage> {
  for await (const event of events) {
    yield { id: String(event.sequence), data: event };
  }
}

function parseSequence(lastEventId: string | null): number | undefined {
  if (lastEventId === null) {
    return undefined;
  }
  const sequence = Number.parseInt(lastEventId, 10);
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : undefined;
}
