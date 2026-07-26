import type {
  ExecutionEvent,
  IncomingExecuteHandler,
  PeerConnection,
  PeerTransport,
} from "@mesh/protocol";

const IN_PROCESS_URL = "inprocess://local";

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

      return {
        execute(envelope, options): AsyncIterable<ExecutionEvent> {
          return handler(envelope, options);
        },
        async close() {},
      } satisfies PeerConnection;
    },

    async close() {
      storedHandler = null;
    },
  };
}
