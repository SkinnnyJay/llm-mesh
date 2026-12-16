import { HttpStatus, MeshErrorCode } from "@mesh/domain";
import { MAX_CHALLENGE_CHARS } from "@mesh/protocol";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { NodeRouteHooks } from "./server-types.js";
import { UNKNOWN_NAME } from "./unknown.js";

const AttestationChallengeBodySchema = z
  .object({ challenge: z.string().min(1).max(MAX_CHALLENGE_CHARS) })
  .strict();

function registerChallengeRoute(
  app: FastifyInstance,
  issueAttestation: NonNullable<NodeRouteHooks["issueAttestation"]>,
): void {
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

/** Health and the read-only description of the node. */
export function registerInfoRoutes(app: FastifyInstance, options: NodeRouteHooks): void {
  const nodeId = options.nodeId ?? UNKNOWN_NAME;
  app.get("/health", async () => ({ ok: true, nodeId }));

  const { getCapabilities, getStats, getAttestation, issueAttestation, getProfile } = options;
  if (getCapabilities !== undefined) {
    app.get("/v1/capabilities", async () => getCapabilities());
  }
  if (getStats !== undefined) {
    app.get("/v1/stats", async () => getStats());
  }
  if (getAttestation !== undefined) {
    app.get("/v1/attestation", async () => getAttestation());
  }
  if (issueAttestation !== undefined) registerChallengeRoute(app, issueAttestation);
  if (getProfile !== undefined) {
    app.get("/v1/profile", async () => getProfile());
  }
}
