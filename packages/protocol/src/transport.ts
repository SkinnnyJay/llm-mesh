import type { PublicMeshError } from "@mesh/domain";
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

/**
 * A peer answered and refused, before it streamed any execution event.
 *
 * Distinct from a transport failure because the two want opposite handling: a
 * peer that says no is not a peer that died, so a forwarding node can retire it
 * and try the next candidate instead of failing the request. Transports raise
 * this only for a pre-stream refusal — once events are flowing, a failure is
 * mid-stream by definition and moving to another peer would risk duplicating
 * acknowledged output.
 */
export class PeerRefusedError extends Error {
  readonly error: PublicMeshError;
  /** HTTP status, when the transport had one. Absent on libp2p error frames. */
  readonly status: number | undefined;

  constructor(error: PublicMeshError, status?: number) {
    super(`peer refused with ${error.code}`);
    this.name = "PeerRefusedError";
    this.error = error;
    this.status = status;
  }
}
