import { HttpStatus } from "@mesh/domain";
import Fastify from "fastify";
import { registerActorRoutes } from "./actor-routes.js";
import { registerClientRoutes } from "./client-routes.js";
import { registerEventRoutes } from "./event-routes.js";
import { LabEventBus } from "./events.js";
import { LOOPBACK_HOST } from "./lab-host.js";
import { registerNodeRoutes } from "./node-routes.js";
import { registerWebRoutes } from "./static-routes.js";
import { LabSupervisor } from "./supervisor.js";
import { registerWorkflowRoutes } from "./workflow-routes.js";

const MAX_LAB_PORT = 65_535;

function hostnameOf(value: string): string | null {
  try {
    return new URL(value.includes("://") ? value : `http://${value}`).hostname;
  } catch {
    return null;
  }
}

/**
 * The lab can start processes and send chats, and it listens on a loopback
 * port any web page in the user's browser can reach. A page on another site
 * can rebind its own name to 127.0.0.1 or post a form here; both arrive with
 * that site's name as Host or Origin, so refusing every name that is not this
 * machine's closes the route. The port is not compared, so the Vite dev
 * server's proxy still works.
 */
function allowedNames(bindHost: string): ReadonlySet<string> {
  return new Set([bindHost, LOOPBACK_HOST, "localhost", "[::1]"].map((name) => name.toLowerCase()));
}

export type LabServerOptions = {
  host: string;
  port: number;
  seedDemo?: boolean;
};

export async function startLabServer(options: LabServerOptions) {
  const bus = new LabEventBus();
  const supervisor = new LabSupervisor(bus);
  const app = Fastify({ logger: false });
  const names = allowedNames(options.host);
  app.addHook("onRequest", async (request, reply) => {
    const host = hostnameOf(request.headers.host ?? "");
    const origin = request.headers.origin;
    const originHost = origin === undefined ? undefined : hostnameOf(origin);
    if (
      host === null ||
      !names.has(host) ||
      (originHost !== undefined && !names.has(originHost ?? ""))
    ) {
      await reply.code(HttpStatus.Forbidden).send({ error: "forbidden" });
    }
  });

  app.get("/api/health", async () => ({ ok: true, lab: true }));
  app.get("/api/topology", async () => supervisor.topology());
  registerEventRoutes(app, bus);
  registerActorRoutes(app, supervisor, bus);
  registerNodeRoutes(app, supervisor);
  registerClientRoutes(app, supervisor);
  registerWorkflowRoutes(app, supervisor);
  registerWebRoutes(app);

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
  const host = process.env.MESH_LAB_HOST ?? LOOPBACK_HOST;
  const port = Number(process.env.MESH_LAB_PORT ?? "8800");
  const allowRemote = process.env.MESH_LAB_ALLOW_REMOTE === "1";
  const loopback = host === LOOPBACK_HOST || host === "localhost" || host === "::1";
  if (!loopback && !allowRemote) {
    throw new Error(`refusing non-loopback bind ${host} without MESH_LAB_ALLOW_REMOTE=1`);
  }
  if (!Number.isInteger(port) || port < 1 || port > MAX_LAB_PORT) {
    throw new Error(`invalid MESH_LAB_PORT: ${process.env.MESH_LAB_PORT}`);
  }
  return { host, port };
}
