import { HttpStatus } from "@mesh/domain";
import type { FastifyInstance } from "fastify";
import type { LabEventBus } from "./events.js";

/** Recent events, and the server-sent stream of new ones. */
export function registerEventRoutes(app: FastifyInstance, bus: LabEventBus): void {
  app.get("/api/events/recent", async () => ({ events: bus.getRecent() }));

  app.get("/api/events", (request, reply) => {
    const unsubscribe = bus.onEvent((event) => {
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    if (unsubscribe === null) {
      reply.code(HttpStatus.ServiceUnavailable);
      return { error: "event_subscriber_capacity_reached" };
    }
    reply.hijack();
    reply.raw.writeHead(HttpStatus.Ok, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    reply.raw.write(`data: ${JSON.stringify({ kind: "hello", at: Date.now() })}\n\n`);

    for (const event of bus.getRecent()) {
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    }

    request.raw.on("close", () => {
      unsubscribe();
    });
  });
}
