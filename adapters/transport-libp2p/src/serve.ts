/** Server half of the libp2p transport: one handler per mesh protocol id. */
import type { Stream } from "@libp2p/interface";
import { MeshErrorCode, publicError, type PublicMeshError } from "@mesh/domain";
import type { IncomingExecuteHandler } from "@mesh/protocol";
import { encodeLine, ExecuteRequestSchema, readLines } from "./wire.js";

export function errorFrame(code: MeshErrorCode, message: string): { error: PublicMeshError } {
  return { error: publicError(code, message) };
}

export function notFound(message: string): { error: PublicMeshError } {
  return errorFrame(MeshErrorCode.NotFound, message);
}

/** Reads one JSON request line, writes one JSON response line, closes. */
export async function serveRequest(
  stream: Stream,
  respond: (request: unknown) => Promise<unknown>,
): Promise<void> {
  try {
    const lines = readLines(stream)[Symbol.asyncIterator]();
    const first = await lines.next();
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
          ...errorFrame(MeshErrorCode.SchemaInvalid, "envelope failed schema validation"),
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
