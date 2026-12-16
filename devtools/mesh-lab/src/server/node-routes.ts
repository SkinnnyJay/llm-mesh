import { HttpStatus } from "@mesh/domain";
import type { FastifyInstance } from "fastify";
import { actorIdOf, CreateNodeBody, errorText } from "./request-schemas.js";
import type { LabSupervisor } from "./supervisor.js";

function registerCreateRoute(app: FastifyInstance, supervisor: LabSupervisor): void {
  app.post("/api/nodes", async (request, reply) => {
    const parsed = CreateNodeBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(HttpStatus.BadRequest);
      return { error: "invalid_node_request" };
    }
    const body = parsed.data;
    const actor = await supervisor.createNode({
      ...(body.label !== undefined ? { label: body.label } : {}),
      ...(body.trustProfile !== undefined ? { trustProfile: body.trustProfile } : {}),
      ...(body.executor !== undefined ? { executor: body.executor } : {}),
      ...(body.peerIds !== undefined ? { peerIds: body.peerIds } : {}),
    });
    reply.code(HttpStatus.Created);
    return { actor, topology: supervisor.topology() };
  });
}

export function registerNodeRoutes(app: FastifyInstance, supervisor: LabSupervisor): void {
  registerCreateRoute(app, supervisor);

  app.delete<{ Params: { id: string } }>("/api/nodes/:id", async (request, reply) => {
    const id = actorIdOf(request, reply);
    if (id === null) return reply;
    try {
      await supervisor.stopNode(id);
    } catch (error) {
      reply.code(HttpStatus.NotFound);
      return { error: errorText(error) };
    }
    return { ok: true, topology: supervisor.topology() };
  });

  app.post<{ Params: { id: string } }>("/api/nodes/:id/restart", async (request, reply) => {
    const id = actorIdOf(request, reply);
    if (id === null) return reply;
    let actor: Awaited<ReturnType<typeof supervisor.restartNode>>;
    try {
      actor = await supervisor.restartNode(id);
    } catch (error) {
      reply.code(HttpStatus.NotFound);
      return { error: errorText(error) };
    }
    return { actor, topology: supervisor.topology() };
  });
}
