import { HttpStatus, MeshErrorCode } from "@mesh/domain";
import {
  CheckpointPushProofSchema,
  decideCheckpointExport,
  parseBearerToken,
  SessionCheckpointSchema,
  SignedGrantSchema,
} from "@mesh/protocol";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { NodeRouteHooks } from "./server-types.js";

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

async function refuseExport(reply: FastifyReply, decision: "closed" | "unauthorized") {
  await reply.code(decision === "closed" ? HttpStatus.Forbidden : HttpStatus.Unauthorized).send({
    error: {
      code: MeshErrorCode.PolicyDeny,
      message:
        decision === "closed"
          ? "checkpoint export is disabled on this node"
          : "checkpoint export requires a bearer token",
    },
  });
}

function registerExportRoute(
  app: FastifyInstance,
  options: NodeRouteHooks,
  exportCheckpoint: NonNullable<NodeRouteHooks["exportCheckpoint"]>,
): void {
  app.get<{ Params: { sessionId: string } }>(
    "/v1/sessions/:sessionId/checkpoint",
    async (request, reply) => {
      const decision = decideCheckpointExport(
        options.checkpointExport,
        parseBearerToken(request.headers.authorization),
      );
      if (decision !== "allow") {
        await refuseExport(reply, decision);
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

function registerRehydrateRoute(
  app: FastifyInstance,
  rehydrateCheckpoint: NonNullable<NodeRouteHooks["rehydrateCheckpoint"]>,
): void {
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

export function registerCheckpointRoutes(app: FastifyInstance, options: NodeRouteHooks): void {
  const { exportCheckpoint, rehydrateCheckpoint } = options;
  if (exportCheckpoint !== undefined) registerExportRoute(app, options, exportCheckpoint);
  if (rehydrateCheckpoint !== undefined) registerRehydrateRoute(app, rehydrateCheckpoint);
}
