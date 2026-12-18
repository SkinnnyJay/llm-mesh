import type { Stream } from "@libp2p/interface";
import { MeshErrorCode, type PublicMeshError, publicError } from "@mesh/domain";
import type { IncomingExecuteHandler } from "@mesh/protocol";
import { DEFAULT_REQUEST_READ_TIMEOUT_MS } from "./types.js";
import { ExecuteRequestSchema, encodeLine, readLines } from "./wire.js";

export function errorFrame(code: MeshErrorCode, message: string): { error: PublicMeshError } {
  return { error: publicError(code, message) };
}

export function notFound(message: string): { error: PublicMeshError } {
  return errorFrame(MeshErrorCode.NotFound, message);
}

export interface ServeLimits {
  executionTimeoutMs: number;
  requestReadTimeoutMs: number;
  maxConcurrentExecutions: number;
  /** Shared by every stream of one node, so the cap is node-wide. */
  active: { count: number };
}

/** Rejects when the peer has not delivered by the deadline; the caller resets the stream. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("mesh libp2p transport: request read timed out")),
      ms,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads one JSON request line, writes one JSON response line, closes. */
export async function serveRequest(
  stream: Stream,
  respond: (request: unknown) => Promise<unknown>,
  readTimeoutMs: number = DEFAULT_REQUEST_READ_TIMEOUT_MS,
): Promise<void> {
  try {
    const lines = readLines(stream)[Symbol.asyncIterator]();
    const first = await withDeadline(lines.next(), readTimeoutMs);
    if (first.done === true) {
      await stream.close();
      return;
    }
    stream.send(encodeLine(await respond(JSON.parse(first.value))));
    if (stream.writableNeedsDrain) {
      await stream.onDrain();
    }
    await stream.close();
  } catch (cause) {
    stream.abort(cause instanceof Error ? cause : new Error(String(cause)));
  }
}

export async function serveStream(
  stream: Stream,
  handler: IncomingExecuteHandler,
  limits: ServeLimits,
): Promise<void> {
  const controller = new AbortController();
  stream.addEventListener("close", () => controller.abort());
  let slotHeld = false;
  let timer: NodeJS.Timeout | undefined;

  try {
    const lines = readLines(stream)[Symbol.asyncIterator]();
    const first = await withDeadline(lines.next(), limits.requestReadTimeoutMs);
    if (first.done === true) {
      await stream.close();
      return;
    }

    const request = ExecuteRequestSchema.safeParse(JSON.parse(first.value));
    if (!request.success) {
      stream.send(
        encodeLine({
          ...errorFrame(MeshErrorCode.SchemaInvalid, "envelope failed schema validation"),
        }),
      );
      await stream.close();
      return;
    }

    if (limits.active.count >= limits.maxConcurrentExecutions) {
      stream.send(
        encodeLine(
          errorFrame(MeshErrorCode.ResourceExceeded, "node execution capacity is exhausted"),
        ),
      );
      await stream.close();
      return;
    }
    limits.active.count += 1;
    slotHeld = true;
    // Past the deadline the stream is reset as well as signalled: an executor
    // that ignores the signal must not be able to hold a slot for ever.
    timer = setTimeout(() => {
      controller.abort();
      stream.abort(new Error("mesh libp2p transport: execution deadline exceeded"));
    }, limits.executionTimeoutMs);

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
  } finally {
    clearTimeout(timer);
    if (slotHeld) limits.active.count -= 1;
  }
}
