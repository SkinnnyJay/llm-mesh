import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HttpStatus } from "@mesh/domain";
import Fastify from "fastify";
import { z } from "zod";
import { createWorkflowScenario } from "../shared/lab-types.js";
import { LAB_EXECUTORS, LabEventBus, TRUST_PROFILES } from "./events.js";
import { LabSupervisor } from "./supervisor.js";

const RELATED_EVENT_LIMIT = 40;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WEB_DIST = path.join(ROOT, "dist/web");
const MAX_LAB_MESSAGE_CHARS = 8_192;

const MAX_ACTOR_ID_CHARS = 64;
const ActorId = z
  .string()
  .min(1)
  .max(MAX_ACTOR_ID_CHARS)
  .regex(/^[A-Za-z0-9_-]+$/);

const ActorParams = z.object({ id: ActorId }).strict();

function actorIdOf(
  request: { params: unknown },
  reply: { code(status: number): { send(body: unknown): unknown } },
): string | null {
  const parsed = ActorParams.safeParse(request.params);
  if (parsed.success) return parsed.data.id;
  reply.code(HttpStatus.BadRequest).send({ error: "invalid actor id" });
  return null;
}

const CreateNodeBody = z
  .object({
    label: z.string().min(1).optional(),
    trustProfile: z.enum(TRUST_PROFILES).optional(),
    executor: z.enum(LAB_EXECUTORS).optional(),
    peerIds: z.array(ActorId).optional(),
  })
  .strict();

const CreateClientBody = z
  .object({
    gatewayId: ActorId.optional(),
    label: z.string().min(1).optional(),
  })
  .strict();

const ChatBody = z
  .object({
    message: z.string().min(1).max(MAX_LAB_MESSAGE_CHARS),
  })
  .strict();

const WorkflowBody = z
  .object({
    source: z.enum(["jira", "slack"]),
    sensitivity: z.enum(["private", "public"]),
    message: z.string().min(1).max(MAX_LAB_MESSAGE_CHARS),
  })
  .strict();

const MAX_LAB_PORT = 65_535;

export type LabServerOptions = {
  host: string;
  port: number;
  seedDemo?: boolean;
};

export async function startLabServer(options: LabServerOptions) {
  const bus = new LabEventBus();
  const supervisor = new LabSupervisor(bus);
  const app = Fastify({ logger: false });

  app.get("/api/health", async () => ({ ok: true, lab: true }));

  app.get("/api/topology", async () => supervisor.topology());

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
      .filter((e) => {
        if (e.kind === "actor.up" || e.kind === "actor.down") {
          return e.actorId === actor.id;
        }
        if (e.kind === "wire") {
          return e.from === actor.id || e.to === actor.id;
        }
        return false;
      })
      .slice(-RELATED_EVENT_LIMIT);
    return { actor, recent, topology: supervisor.topology() };
  });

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

  app.delete<{ Params: { id: string } }>("/api/nodes/:id", async (request, reply) => {
    const id = actorIdOf(request, reply);
    if (id === null) return reply;
    try {
      await supervisor.stopNode(id);
    } catch (error) {
      reply.code(HttpStatus.NotFound);
      return { error: error instanceof Error ? error.message : String(error) };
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
      return { error: error instanceof Error ? error.message : String(error) };
    }
    return { actor, topology: supervisor.topology() };
  });

  app.post("/api/clients", async (request, reply) => {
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
      return { error: error instanceof Error ? error.message : String(error) };
    }
    reply.code(HttpStatus.Created);
    return { actor, topology: supervisor.topology() };
  });

  app.delete<{ Params: { id: string } }>("/api/clients/:id", async (request, reply) => {
    const id = actorIdOf(request, reply);
    if (id === null) return reply;
    try {
      supervisor.stopClient(id);
    } catch (error) {
      reply.code(HttpStatus.NotFound);
      return { error: error instanceof Error ? error.message : String(error) };
    }
    return { ok: true, topology: supervisor.topology() };
  });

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
      reply.code(
        error instanceof Error && error.message.startsWith("unknown client:")
          ? HttpStatus.NotFound
          : HttpStatus.BadRequest,
      );
      return {
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  app.post("/api/workflows/run", async (request, reply) => {
    const parsed = WorkflowBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(HttpStatus.BadRequest);
      return { error: "invalid_workflow_request" };
    }
    try {
      const result = await supervisor.runWorkflow(createWorkflowScenario(parsed.data));
      return { ...result, topology: supervisor.topology() };
    } catch (error) {
      reply.code(HttpStatus.BadRequest);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith("/api/")) {
      reply.code(HttpStatus.NotFound);
      return { error: "not_found" };
    }
    const urlPath = request.url.split("?")[0] ?? "/";
    const relative = urlPath === "/" || urlPath === "" ? "index.html" : urlPath.replace(/^\//, "");
    if (relative.includes("..")) {
      reply.code(HttpStatus.BadRequest);
      return "bad path";
    }
    try {
      const filePath = path.join(WEB_DIST, relative);
      const content = await readFile(filePath);
      const type = relative.endsWith(".js")
        ? "text/javascript"
        : relative.endsWith(".css")
          ? "text/css"
          : relative.endsWith(".svg")
            ? "image/svg+xml"
            : relative.endsWith(".html") || relative === "index.html"
              ? "text/html"
              : "application/octet-stream";
      reply.type(type);
      return content;
    } catch {
      try {
        const fallback = await readFile(path.join(WEB_DIST, "index.html"));
        reply.type("text/html");
        return fallback;
      } catch {
        reply.code(HttpStatus.ServiceUnavailable);
        return "mesh-lab web UI not built — run: npm run lab:build";
      }
    }
  });

  if (options.seedDemo !== false) {
    await supervisor.seedDemo();
  }

  await app.listen({ host: options.host, port: options.port });

  return {
    host: options.host,
    port: options.port,
    app,
    bus,
    supervisor,
    async stop() {
      await supervisor.shutdown();
      await app.close();
    },
  };
}

export function assertLabEnv(): void {
  if (process.env.MESH_LAB !== "1") {
    throw new Error("mesh-lab refuses to start without MESH_LAB=1 (local insecure debug only)");
  }
}

export function resolveLabBind(): { host: string; port: number } {
  const host = process.env.MESH_LAB_HOST ?? "127.0.0.1";
  const port = Number(process.env.MESH_LAB_PORT ?? "8800");
  const allowRemote = process.env.MESH_LAB_ALLOW_REMOTE === "1";
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!loopback && !allowRemote) {
    throw new Error(`refusing non-loopback bind ${host} without MESH_LAB_ALLOW_REMOTE=1`);
  }
  if (!Number.isInteger(port) || port < 1 || port > MAX_LAB_PORT) {
    throw new Error(`invalid MESH_LAB_PORT: ${process.env.MESH_LAB_PORT}`);
  }
  return { host, port };
}
