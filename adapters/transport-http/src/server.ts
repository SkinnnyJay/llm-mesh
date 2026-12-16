import { fastifySSE } from "@fastify/sse";
import { MS_PER_SECOND } from "@mesh/domain";
import type { IncomingExecuteHandler } from "@mesh/protocol";
import Fastify from "fastify";
import { registerCheckpointRoutes } from "./checkpoint-routes.js";
import { resolveConnectionLimits, trackConnections } from "./connection-limits.js";
import { type ExecutionLimits, registerExecuteRoute } from "./execute-route.js";
import { registerInfoRoutes } from "./info-routes.js";
import type { HttpServer, NodeRouteHooks } from "./server-types.js";

export type { CheckpointHooks, HttpServer, NodeRouteHooks } from "./server-types.js";

const BODY_LIMIT_BYTES = 1_048_576;
const DEFAULT_MAX_CONCURRENT_EXECUTIONS = 32;
const DEFAULT_EXECUTION_TIMEOUT_MS = 120_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MIN_CONNECTION_CHECK_MS = 50;
const CHECKS_PER_TIMEOUT = 4;

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function executionLimits(options: NodeRouteHooks): ExecutionLimits {
  return {
    maxConcurrentExecutions: positiveInteger(
      "maxConcurrentExecutions",
      options.maxConcurrentExecutions ?? DEFAULT_MAX_CONCURRENT_EXECUTIONS,
    ),
    executionTimeoutMs: positiveInteger(
      "executionTimeoutMs",
      options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS,
    ),
  };
}

function createApp(options: NodeRouteHooks, requestTimeoutMs: number) {
  const slowClientLimits = {
    headersTimeout: requestTimeoutMs,
    connectionsCheckingInterval: Math.max(
      MIN_CONNECTION_CHECK_MS,
      Math.min(MS_PER_SECOND, Math.floor(requestTimeoutMs / CHECKS_PER_TIMEOUT)),
    ),
  };
  return Fastify({
    bodyLimit: BODY_LIMIT_BYTES,
    requestTimeout: requestTimeoutMs,
    ...(options.https !== undefined
      ? { https: { ...options.https, ...slowClientLimits } }
      : { http: slowClientLimits }),
  });
}

export async function startHttpServer(
  handler: IncomingExecuteHandler,
  options: NodeRouteHooks & { host: string; port: number },
): Promise<HttpServer> {
  const connectionLimits = resolveConnectionLimits(options);
  const requestTimeoutMs = positiveInteger(
    "requestTimeoutMs",
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const app = createApp(options, requestTimeoutMs);
  const connections = trackConnections(app.server, connectionLimits);
  await app.register(fastifySSE);
  const limits = executionLimits(options);

  registerInfoRoutes(app, options);
  registerCheckpointRoutes(app, options);
  registerExecuteRoute(app, handler, limits);

  const baseUrl = await app.listen({ host: options.host, port: options.port });

  return {
    baseUrl,
    async close() {
      connections.destroyUnanswered();
      await app.close();
    },
  };
}
