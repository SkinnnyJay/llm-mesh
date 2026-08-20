import type {
  ExecutionEvent,
  IncomingExecuteHandler,
  PeerConnection,
  PeerTransport,
} from "@mesh/protocol";

const IN_PROCESS_URL = "inprocess://local";

/**
 * Drives `source` eagerly, the way a networked transport's server side does,
 * and republishes its events to a single consumer.
 *
 * Handing the handler's generator straight to the caller looked simpler, but it
 * made this transport the only PeerTransport that is pull-driven: a handler
 * suspended at `yield` never reached the code after it, so a caller's abort
 * could not reach a signal listener the handler had not registered yet. HTTP
 * and libp2p both run the handler on the server side independently of how fast
 * the client reads, and the PeerTransport contract encodes that.
 */
function pump(
  source: AsyncIterable<ExecutionEvent>,
  stop: () => void,
): AsyncIterable<ExecutionEvent> {
  const queue: ExecutionEvent[] = [];
  const waiters: Array<() => void> = [];
  let done = false;
  let failure: unknown = null;

  const wake = (): void => {
    while (waiters.length > 0) waiters.shift()!();
  };

  const drained = (async () => {
    try {
      for await (const event of source) {
        queue.push(event);
        wake();
      }
    } catch (error) {
      failure = error;
    } finally {
      done = true;
      wake();
    }
  })();

  return {
    async *[Symbol.asyncIterator]() {
      try {
        for (;;) {
          while (queue.length > 0) yield queue.shift()!;
          if (failure !== null) throw failure;
          if (done) return;
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
      } finally {
        // The consumer stopped early: cancel the handler and let it unwind.
        stop();
        await drained.catch(() => undefined);
      }
    },
  };
}

export function createInProcessTransport(): PeerTransport {
  let storedHandler: IncomingExecuteHandler | null = null;

  return {
    async listen(handler) {
      storedHandler = handler;
      return { baseUrl: IN_PROCESS_URL };
    },

    async dial(baseUrl) {
      if (baseUrl !== IN_PROCESS_URL) {
        throw new Error(`in-process transport cannot dial: ${baseUrl}`);
      }
      if (storedHandler === null) {
        throw new Error("in-process transport: listen() must be called before dial()");
      }
      const handler = storedHandler;
      const connection = new AbortController();

      return {
        execute(envelope, options): AsyncIterable<ExecutionEvent> {
          const call = new AbortController();
          const signal =
            options?.signal === undefined
              ? AbortSignal.any([connection.signal, call.signal])
              : AbortSignal.any([connection.signal, call.signal, options.signal]);

          return pump(handler(envelope, { ...options, signal }), () => call.abort());
        },
        async close() {
          connection.abort();
        },
      } satisfies PeerConnection;
    },

    async close() {
      storedHandler = null;
    },
  };
}
