import type { Envelope } from "./envelope.js";
import type { ExecutionEvent } from "./events.js";

export type IncomingExecuteHandler = (
  envelope: Envelope,
  options?: { resumeFromSequence?: number; signal?: AbortSignal },
) => AsyncIterable<ExecutionEvent>;

export interface PeerConnection {
  execute(
    envelope: Envelope,
    options?: { resumeFromSequence?: number; signal?: AbortSignal },
  ): AsyncIterable<ExecutionEvent>;
  close(): Promise<void>;
}

export interface PeerTransport {
  listen(handler: IncomingExecuteHandler): Promise<{ baseUrl: string }>;
  dial(baseUrl: string): Promise<PeerConnection>;
  close(): Promise<void>;
}
