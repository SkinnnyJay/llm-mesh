import { HttpStatus } from "@mesh/domain";
import type { FastifyInstance } from "fastify";
import type { LabEvent, LabEventBus } from "./events.js";
import { actorIdOf } from "./request-schemas.js";
import type { LabSupervisor } from "./supervisor.js";

const RELATED_EVENT_LIMIT = 40;

function concerns(event: LabEvent, actorId: string): boolean {
  if (event.kind === "actor.up" || event.kind === "actor.down") {
    return event.actorId === actorId;
  }
  if (event.kind === "wire") {
    return event.from === actorId || event.to === actorId;
  }
  return false;
}

export function registerActorRoutes(
  app: FastifyInstance,
  supervisor: LabSupervisor,
  bus: LabEventBus,
): void {
  app.get<{ Params: { id: string } }>("/api/actors/:id", async (request, reply) => {
    const id = actorIdOf(request, reply);
    if (id === null) return reply;
    const actor = await supervisor.refreshActor(id);
    if (!actor) {
      reply.code(HttpStatus.NotFound);
      return { error: "not_found" };
    }
    const recent = bus
      .getRecent()
      .filter((event) => concerns(event, actor.id))
      .slice(-RELATED_EVENT_LIMIT);
    return { actor, recent, topology: supervisor.topology() };
  });
}
