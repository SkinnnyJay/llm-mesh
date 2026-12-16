import { BYTES_PER_KIB, MeshErrorCode, publicError } from "@mesh/domain";
import type { ExecutionEvent, ExecutorRequest } from "@mesh/node-core";
import { type OllamaChunk, parseChunk } from "./ollama-chunk.js";
import { reason, truncate } from "./ollama-reason.js";

/** Reject a malformed NDJSON line before it can grow process memory without bound. */
const MAX_STREAM_BUFFER_KIB = 256;
export const MAX_OLLAMA_STREAM_BUFFER_BYTES = MAX_STREAM_BUFFER_KIB * BYTES_PER_KIB;

/** Numbers one request's events in order. */
export function createEventCursor(request: ExecutorRequest) {
  const { requestId, signal } = request;
  let sequence = 0;
  const failure = (code: MeshErrorCode, message: string): ExecutionEvent => ({
    requestId,
    sequence: sequence++,
    type: "failed",
    error: publicError(code, message),
  });
  return {
    isAborted: (): boolean => signal?.aborted ?? false,
    failure,
    cancelled: (): ExecutionEvent => failure(MeshErrorCode.Cancelled, "execution cancelled"),
    accepted: (): ExecutionEvent => ({ requestId, sequence: sequence++, type: "accepted" }),
    completed: (): ExecutionEvent => ({ requestId, sequence: sequence++, type: "completed" }),
    token: (text: string): ExecutionEvent => ({
      requestId,
      sequence: sequence++,
      type: "token",
      text,
    }),
    usage: (usage: NonNullable<OllamaChunk["usage"]>): ExecutionEvent => ({
      requestId,
      sequence: sequence++,
      type: "usage",
      ...usage,
    }),
  };
}

export type EventCursor = ReturnType<typeof createEventCursor>;

/** The events for one line. Returns true once the run has ended. */
function* emitLine(cursor: EventCursor, line: string): Generator<ExecutionEvent, boolean> {
  const chunk = parseChunk(line);
  if (chunk === null) return false;
  if (chunk.error !== null) {
    yield cursor.failure(
      MeshErrorCode.ExecutorUnavailable,
      `ollama reported an error: ${truncate(chunk.error)}`,
    );
    return true;
  }
  if (chunk.content !== null) yield cursor.token(chunk.content);
  if (!chunk.done) return false;
  if (chunk.usage !== null) yield cursor.usage(chunk.usage);
  yield cursor.completed();
  return true;
}

function* emitLines(cursor: EventCursor, lines: string[]): Generator<ExecutionEvent, boolean> {
  for (const line of lines) {
    if (cursor.isAborted()) {
      yield cursor.cancelled();
      return true;
    }
    if (yield* emitLine(cursor, line)) return true;
  }
  return false;
}

type Reader = ReadableStreamDefaultReader<Uint8Array>;

/** Reads one chunk. Returns null after reporting why the stream cannot continue. */
async function* readChunk(
  cursor: EventCursor,
  reader: Reader,
): AsyncGenerator<ExecutionEvent, Awaited<ReturnType<Reader["read"]>> | null> {
  if (cursor.isAborted()) {
    yield cursor.cancelled();
    return null;
  }
  try {
    return await reader.read();
  } catch (error) {
    yield cursor.isAborted()
      ? cursor.cancelled()
      : cursor.failure(MeshErrorCode.Internal, `ollama stream failed: ${reason(error)}`);
    return null;
  }
}

export async function* readOllamaStream(
  cursor: EventCursor,
  body: ReadableStream<Uint8Array>,
): AsyncIterable<ExecutionEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const read = yield* readChunk(cursor, reader);
      if (read === null) return;

      // At end of stream, flush the decoder and treat the remainder as a
      // complete line. Dropping it reports success for a run the daemon
      // failed whenever its final line lacks a trailing newline.
      buffer += read.done ? decoder.decode() : decoder.decode(read.value, { stream: true });
      if (Buffer.byteLength(buffer, "utf8") > MAX_OLLAMA_STREAM_BUFFER_BYTES) {
        yield cursor.failure(
          MeshErrorCode.ResourceExceeded,
          "ollama stream buffer exceeded byte budget",
        );
        return;
      }
      const lines = buffer.split("\n");
      buffer = read.done ? "" : (lines.pop() ?? "");

      if (yield* emitLines(cursor, lines)) return;
      if (read.done) break;
    }

    yield cursor.completed();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
