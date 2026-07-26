import type { PeerConnection, PeerTransport } from "@mesh/protocol";
import { createHttpPeerConnection } from "./client.js";
import { startHttpServer, type CheckpointHooks, type HttpServer } from "./server.js";

export type { CheckpointHooks } from "./server.js";

export interface HttpPeerTransportOptions extends CheckpointHooks {
  host?: string;
  port?: number;
  nodeId?: string;
}

export function createHttpPeerTransport(
  options: HttpPeerTransportOptions = {},
): PeerTransport {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const connections: PeerConnection[] = [];
  let server: HttpServer | null = null;

  return {
    async listen(handler) {
      if (server !== null) {
        throw new Error("http transport: listen() already called");
      }
      server = await startHttpServer(handler, {
        host,
        port,
        ...(options.nodeId !== undefined ? { nodeId: options.nodeId } : {}),
        checkpoints: {
          ...(options.exportCheckpoint !== undefined
            ? { exportCheckpoint: options.exportCheckpoint }
            : {}),
          ...(options.rehydrateCheckpoint !== undefined
            ? { rehydrateCheckpoint: options.rehydrateCheckpoint }
            : {}),
        },
      });
      return { baseUrl: server.baseUrl };
    },

    async dial(baseUrl) {
      const connection = createHttpPeerConnection(baseUrl);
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
