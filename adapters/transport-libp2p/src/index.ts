import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import type { Libp2p, Stream } from "@libp2p/interface";
import { tcp } from "@libp2p/tcp";
import type {
  Envelope,
  ExecutionEvent,
  IncomingExecuteHandler,
  PeerConnection,
  PeerTransport,
} from "@mesh/protocol";
import { multiaddr } from "@multiformats/multiaddr";
import { createLibp2p } from "libp2p";
import {
  encodeLine,
  ExecuteRequestSchema,
  ExecuteResponseSchema,
  EXECUTE_PROTOCOL,
  readLines,
} from "./wire.js";

export { EXECUTE_PROTOCOL } from "./wire.js";

export interface Libp2pPeerTransportOptions {
  /** Multiaddr to listen on. Defaults to an ephemeral loopback TCP port. */
  listenAddress?: string;
}

/**
 * A second {@link PeerTransport} implementation, proving the port is not
 * HTTP-shaped. `baseUrl` is a dialable multiaddr including the peer id, e.g.
 * `/ip4/127.0.0.1/tcp/54321/p2p/12D3Koo...`.
 */
export function createLibp2pPeerTransport(
  options: Libp2pPeerTransportOptions = {},
): PeerTransport {
  const listenAddress = options.listenAddress ?? "/ip4/127.0.0.1/tcp/0";
  let node: Libp2p | null = null;

  async function ensureNode(listen: string[]): Promise<Libp2p> {
    node ??= await createLibp2p({
      addresses: { listen },
      transports: [tcp()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
    });
    return node;
  }

  return {
    async listen(handler) {
      if (node !== null) {
        throw new Error("libp2p transport: listen() must be the first call");
      }
      const libp2p = await ensureNode([listenAddress]);
      await libp2p.handle(EXECUTE_PROTOCOL, (stream) => {
        void serveStream(stream, handler);
      });

      const address = libp2p.getMultiaddrs().at(0);
      if (address === undefined) {
        throw new Error(`libp2p transport: no listen address for ${listenAddress}`);
      }
      return { baseUrl: address.toString() };
    },

    async dial(baseUrl) {
      const libp2p = await ensureNode([]);
      const address = multiaddr(baseUrl);
      const connection = await libp2p.dial(address);

      return {
        execute(envelope, executeOptions): AsyncIterable<ExecutionEvent> {
          return streamExecute(connection.newStream(EXECUTE_PROTOCOL), envelope, executeOptions);
        },
        async close() {
          await connection.close();
        },
      } satisfies PeerConnection;
    },

    async close() {
      await node?.stop();
      node = null;
    },
  };
}

async function serveStream(
  stream: Stream,
  handler: IncomingExecuteHandler,
): Promise<void> {
  // A premature client disconnect and normal completion both close the stream;
  // in the latter case the handler has already finished.
  const controller = new AbortController();
  stream.addEventListener("close", () => controller.abort());

  try {
    const lines = readLines(stream)[Symbol.asyncIterator]();
    const first = await lines.next();
    if (first.done === true) {
      await stream.close();
      return;
    }

    const request = ExecuteRequestSchema.safeParse(JSON.parse(first.value));
    if (!request.success) {
      stream.send(
        encodeLine({
          error: { code: "INVALID_REQUEST", message: "envelope failed schema validation" },
        }),
      );
      await stream.close();
      return;
    }

    const { envelope, resumeFromSequence } = request.data;
    const events = handler(envelope, {
      signal: controller.signal,
      ...(resumeFromSequence === undefined ? {} : { resumeFromSequence }),
    });

    for await (const event of events) {
      stream.send(encodeLine({ event }));
      if (stream.writableNeedsDrain) {
        await stream.onDrain();
      }
    }
    await stream.close();
  } catch (cause) {
    stream.abort(cause instanceof Error ? cause : new Error(String(cause)));
  }
}

async function* streamExecute(
  pending: Promise<Stream>,
  envelope: Envelope,
  options?: { resumeFromSequence?: number; signal?: AbortSignal },
): AsyncIterable<ExecutionEvent> {
  const stream = await pending;
  const onAbort = (): void => stream.abort(new Error("mesh libp2p transport: aborted"));
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    stream.send(
      encodeLine({
        envelope,
        ...(options?.resumeFromSequence === undefined
          ? {}
          : { resumeFromSequence: options.resumeFromSequence }),
      }),
    );

    for await (const line of readLines(stream)) {
      const frame = ExecuteResponseSchema.parse(JSON.parse(line));
      if ("error" in frame) {
        throw new Error(
          `mesh libp2p transport: execute failed with ${frame.error.code}`,
        );
      }
      yield frame.event;
    }
    await stream.close();
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
    // Reached when the consumer stops iterating early: reset so the peer stops
    // executing instead of writing into a stream nobody reads.
    if (stream.status === "open") {
      stream.abort(new Error("mesh libp2p transport: stream abandoned"));
    }
  }
}
