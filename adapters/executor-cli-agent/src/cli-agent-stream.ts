import { StringDecoder } from "node:string_decoder";
import { BYTES_PER_KIB, MeshErrorCode, publicError } from "@mesh/domain";
import type { ExecutionEvent, ExecutorRequest } from "@mesh/node-core";
import { parseCliAgentLine } from "./cli-agent-parse.js";

/** The child never ran: a missing binary or an unusable working directory. */
export const SPAWN_FAILED = "spawn-failed";

const MAX_STDOUT_BUFFER_KIB = 256;
const MAX_STDOUT_BUFFER_BYTES = MAX_STDOUT_BUFFER_KIB * BYTES_PER_KIB;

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
    requestId,
    isAborted: (): boolean => signal?.aborted ?? false,
    failure,
    cancelled: (): ExecutionEvent => failure(MeshErrorCode.Cancelled, "execution cancelled"),
    accepted: (): ExecutionEvent => ({ requestId, sequence: sequence++, type: "accepted" }),
    completed: (): ExecutionEvent => ({ requestId, sequence: sequence++, type: "completed" }),
    parse: (line: string): ExecutionEvent[] => parseCliAgentLine(line, requestId, sequence),
    advance(): void {
      sequence++;
    },
  };
}

export type EventCursor = ReturnType<typeof createEventCursor>;

/** Yields a line's events. Returns true once one of them ends the run. */
function* emitLine(cursor: EventCursor, line: string): Generator<ExecutionEvent, boolean> {
  for (const event of cursor.parse(line)) {
    cursor.advance();
    yield event;
    if (event.type === "completed" || event.type === "failed") return true;
  }
  return false;
}

/** Returns true once the run has ended. */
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

/**
 * How stdout ended: `stopped` needs nothing more, `concluded` had its outcome in
 * the unterminated last line, and `open` never reported one.
 */
type StdoutEnd = "stopped" | "concluded" | "open";

/** Splits stdout into lines and yields their events. */
async function* readStdout(
  cursor: EventCursor,
  stdout: AsyncIterable<unknown>,
): AsyncGenerator<ExecutionEvent, StdoutEnd> {
  let buffer = "";
  // A multibyte character can be split across two chunks; decoding each chunk
  // on its own turns both halves into U+FFFD.
  const decoder = new StringDecoder("utf8");
  for await (const chunk of stdout) {
    if (cursor.isAborted()) {
      yield cursor.cancelled();
      return "stopped";
    }

    buffer += decoder.write(chunk as Buffer);
    if (Buffer.byteLength(buffer, "utf8") > MAX_STDOUT_BUFFER_BYTES) {
      yield cursor.failure(
        MeshErrorCode.ResourceExceeded,
        "cli-agent stdout buffer exceeded byte budget",
      );
      return "stopped";
    }
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    if (yield* emitLines(cursor, lines)) return "stopped";
  }

  // stdout closed: a final line without a trailing newline is still a real
  // line. Dropping it reported success for a failed run.
  buffer += decoder.end();
  const concluded = buffer.length > 0 && (yield* emitLine(cursor, buffer));
  return concluded ? "concluded" : "open";
}

/** The events between `accepted` and the end of the child's run. */
export async function* streamChild(
  cursor: EventCursor,
  stdout: AsyncIterable<unknown>,
  exit: () => Promise<number | typeof SPAWN_FAILED>,
): AsyncIterable<ExecutionEvent> {
  let end: StdoutEnd;
  try {
    end = yield* readStdout(cursor, stdout);
  } catch {
    if (cursor.isAborted()) {
      yield cursor.cancelled();
      return;
    }
    yield cursor.failure(MeshErrorCode.Internal, "cli-agent stdout stream error");
    return;
  }
  if (end === "stopped") return;

  if (cursor.isAborted()) {
    yield cursor.cancelled();
    return;
  }
  if (end === "concluded") return;

  const exitCode = await exit();
  if (exitCode === SPAWN_FAILED) {
    yield cursor.failure(MeshErrorCode.ExecutorUnavailable, "cli-agent could not be started");
  } else if (exitCode === 0) {
    yield cursor.completed();
  } else {
    yield cursor.failure(MeshErrorCode.Internal, `cli-agent process exited with code ${exitCode}`);
  }
}
