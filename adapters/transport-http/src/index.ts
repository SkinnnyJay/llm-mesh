import type { PeerConnection, PeerTransport } from "@mesh/protocol";
import {
  createHttpPeerConnection,
  fetchCapabilities,
  fetchCheckpointHttp,
  fetchWithTimeout,
  readJsonWithLimit,
  readResponseBytesWithLimit,
  rehydrateCheckpointHttp,
} from "./client.js";
import type { ConnectionLimits } from "./connection-limits.js";
import {
  startHttpServer,
  type HttpServer,
  type HttpServerStats,
  type NodeRouteHooks,
} from "./server.js";

export type { CheckpointHooks, HttpServerStats, NodeRouteHooks } from "./server.js";
export {
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_MAX_CONNECTIONS_PER_ADDRESS,
  type ConnectionLimits,
  type ConnectionStats,
} from "./connection-limits.js";
export {
  fetchCapabilities,
  fetchCheckpointHttp,
  fetchWithTimeout,
  readJsonWithLimit,
  readResponseBytesWithLimit,
  rehydrateCheckpointHttp,
};

export interface HttpPeerTransportOptions extends NodeRouteHooks {
  host?: string;
  port?: number;
  /**
   * Dispatcher for every outbound request, so peer traffic can be routed
   * through a proxy — SOCKS5, a corporate egress, a Tor daemon — without this
   * adapter depending on any of them. Defaults to the global fetch.
   */
  fetch?: typeof globalThis.fetch;
}

/** The HTTP transport, plus what only an HTTP listener can report or change. */
export interface HttpPeerTransport extends PeerTransport {
  /** Null until `listen()` has run. */
  stats(): HttpServerStats | null;
  /** Applies new connection caps to the listener, if it is listening. */
  setConnectionLimits(limits: ConnectionLimits): void;
}

export function createHttpPeerTransport(
  options: HttpPeerTransportOptions = {},
): HttpPeerTransport {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const connections: PeerConnection[] = [];
  let server: HttpServer | null = null;

  return {
    async listen(handler) {
      if (server !== null) {
        throw new Error("http transport: listen() already called");
      }
      server = await startHttpServer(handler, { ...options, host, port });
      return { baseUrl: server.baseUrl };
    },

    stats() {
      return server?.stats() ?? null;
    },

    setConnectionLimits(limits) {
      server?.setConnectionLimits(limits);
    },

    async dial(baseUrl) {
      const connection = createHttpPeerConnection(
        baseUrl,
        options.executionTimeoutMs,
        options.fetch,
      );
      connections.push(connection);
      return connection;
    },

    async close() {
      while (connections.length > 0) {
        await connections.pop()!.close();
      }
      await server?.close();
      server = null;
    },
  };
}
