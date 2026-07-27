import { MeshErrorCode } from "@mesh/domain";
import {
  EnvelopeSchema,
  ExecutionEventSchema,
  NodeCapabilitiesSchema,
  SessionCheckpointSchema,
} from "@mesh/protocol";
import { z } from "zod";

/** libp2p protocol id for the mesh execute stream. */
export const EXECUTE_PROTOCOL = "/mesh/1/execute";
/** Single request line, single JSON response line. */
export const CAPABILITIES_PROTOCOL = "/mesh/1/capabilities";
export const CHECKPOINT_GET_PROTOCOL = "/mesh/1/checkpoint/get";
export const CHECKPOINT_REHYDRATE_PROTOCOL = "/mesh/1/checkpoint/rehydrate";

const ErrorFrameSchema = z.object({
  error: z.object({ code: z.enum(MeshErrorCode), message: z.string() }),
});

export const CapabilitiesResponseSchema = z.union([
  z.object({ capabilities: NodeCapabilitiesSchema }),
  ErrorFrameSchema,
]);

export const CheckpointGetRequestSchema = z.object({
  sessionId: z.string().min(1),
  /** Shared secret, when the serving node guards its export. */
  auth: z.string().min(1).max(512).optional(),
});

export const CheckpointGetResponseSchema = z.union([
  z.object({ checkpoint: SessionCheckpointSchema }),
  ErrorFrameSchema,
]);

export const CheckpointRehydrateRequestSchema = z.object({
  checkpoint: SessionCheckpointSchema,
});

export const CheckpointRehydrateResponseSchema = z.union([
  z.object({ ok: z.literal(true) }),
  ErrorFrameSchema,
]);

/**
 * One request line, then a newline-delimited JSON response. Yamux does not
 * preserve message boundaries, so frames are delimited rather than assumed.
 */
export const ExecuteRequestSchema = z.object({
  envelope: EnvelopeSchema,
  resumeFromSequence: z.number().int().nonnegative().optional(),
});

export const ExecuteResponseSchema = z.union([
  z.object({ event: ExecutionEventSchema }),
  z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
]);

export type ExecuteResponse = z.infer<typeof ExecuteResponseSchema>;

const encoder = new TextEncoder();

export function encodeLine(value: unknown): Uint8Array {
  return encoder.encode(`${JSON.stringify(value)}\n`);
}

/** Mirrors the HTTP adapter body limit so one frame cannot exhaust memory. */
export const MAX_LINE_BYTES = 1_048_576;

/** Bytes we can decode from a libp2p stream chunk (avoids dual uint8arraylist brands). */
type StreamChunk = { subarray(begin?: number, end?: number): Uint8Array };

export async function* readLines(
  chunks: AsyncIterable<StreamChunk>,
  maxLineBytes: number = MAX_LINE_BYTES,
): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of chunks) {
    buffer += decoder.decode(chunk.subarray(), { stream: true });
    if (buffer.length > maxLineBytes && !buffer.includes("\n")) {
      throw new Error(`mesh libp2p transport: frame exceeds ${maxLineBytes} bytes`);
    }
    let boundary = buffer.indexOf("\n");
    while (boundary !== -1) {
      const line = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 1);
      if (line !== "") {
        yield line;
      }
      boundary = buffer.indexOf("\n");
    }
  }
}
