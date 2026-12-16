import { HttpStatus } from "@mesh/domain";
import type { FastifyInstance } from "fastify";
import { CLIENTS_PATH } from "../shared/lab-routes.js";
import { actorIdOf, ChatBody, CreateClientBody, errorText } from "./request-schemas.js";
import type { LabSupervisor } from "./supervisor.js";

function registerCreateRoute(app: FastifyInstance, supervisor: LabSupervisor): void {
  app.post(CLIENTS_PATH, async (request, reply) => {
    const parsed = CreateClientBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(HttpStatus.BadRequest);
      return { error: "invalid_client_request" };
    }
    const body = parsed.data;
    let actor: ReturnType<typeof supervisor.createClient>;
    try {
      actor = supervisor.createClient({
        ...(body.gatewayId !== undefined ? { gatewayId: body.gatewayId } : {}),
        ...(body.label !== undefined ? { label: body.label } : {}),
      });
    } catch (error) {
      reply.code(HttpStatus.NotFound);
      return { error: errorText(error) };
    }
    reply.code(HttpStatus.Created);
    return { actor, topology: supervisor.topology() };
  });
}

function registerChatRoute(app: FastifyInstance, supervisor: LabSupervisor): void {
  app.post<{ Params: { id: string } }>("/api/clients/:id/chat", async (request, reply) => {
    const id = actorIdOf(request, reply);
    if (id === null) return reply;
    const parsed = ChatBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(HttpStatus.BadRequest);
      return { error: "invalid_chat_request" };
    }
    try {
      const result = await supervisor.chat(id, parsed.data.message);
      return { ...result, topology: supervisor.topology() };
    } catch (error) {
      const unknown = error instanceof Error && error.message.startsWith("unknown client:");
      reply.code(unknown ? HttpStatus.NotFound : HttpStatus.BadRequest);
      return { error: errorText(error) };
    }
  });
}

export function registerClientRoutes(app: FastifyInstance, supervisor: LabSupervisor): void {
  registerCreateRoute(app, supervisor);

  app.delete<{ Params: { id: string } }>("/api/clients/:id", async (request, reply) => {
    const id = actorIdOf(request, reply);
    if (id === null) return reply;
    try {
      supervisor.stopClient(id);
    } catch (error) {
      reply.code(HttpStatus.NotFound);
      return { error: errorText(error) };
    }
    return { ok: true, topology: supervisor.topology() };
  });

  registerChatRoute(app, supervisor);
}
