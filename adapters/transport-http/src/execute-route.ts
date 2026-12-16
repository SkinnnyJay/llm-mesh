import type { SSEMessage } from "@fastify/sse";
import { HttpStatus, MeshErrorCode } from "@mesh/domain";
import {
  type Envelope,
  EnvelopeSchema,
  type ExecutionEvent,
  type IncomingExecuteHandler,
} from "@mesh/protocol";
import type { FastifyInstance, FastifyReply } from "fastify";

export interface ExecutionLimits {
  maxConcurrentExecutions: number;
  executionTimeoutMs: number;
}

async function* toSseMessages(events: AsyncIterable<ExecutionEvent>): AsyncIterable<SSEMessage> {
  for await (const event of events) {
    yield { id: String(event.sequence), data: event };
  }
}

function parseSequence(lastEventId: string | null): number | undefined {
  if (lastEventId === null) {
    return undefined;
  }
  const sequence = Number.parseInt(lastEventId, 10);
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : undefined;
}

/** Streams one execution, cancelling it on disconnect or when it runs out of time. */
async function streamExecution(
  reply: FastifyReply,
  handler: IncomingExecuteHandler,
  envelope: Envelope,
  executionTimeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  const abortOnClose = () => controller.abort();
  reply.raw.on("close", abortOnClose);
  const timer = setTimeout(() => controller.abort(), executionTimeoutMs);
  const resumeFromSequence = parseSequence(reply.sse.lastEventId);
  try {
    await reply.sse.send(
      toSseMessages(
        handler(envelope, {
          signal: controller.signal,
          ...(resumeFromSequence === undefined ? {} : { resumeFromSequence }),
        }),
      ),
    );
  } finally {
    clearTimeout(timer);
    reply.raw.off("close", abortOnClose);
  }
}

export function registerExecuteRoute(
  app: FastifyInstance,
  handler: IncomingExecuteHandler,
  limits: ExecutionLimits,
): void {
  let activeExecutions = 0;

  app.post("/v1/execute", { sse: { kind: "manual", heartbeat: false } }, async (request, reply) => {
    const envelope = EnvelopeSchema.safeParse(request.body);
    if (!envelope.success) {
      await reply.code(HttpStatus.BadRequest).send({
        error: {
          code: MeshErrorCode.SchemaInvalid,
          message: "envelope failed schema validation",
        },
      });
      return;
    }

    if (activeExecutions >= limits.maxConcurrentExecutions) {
      await reply.code(HttpStatus.ServiceUnavailable).send({
        error: {
          code: MeshErrorCode.ResourceExceeded,
          message: "node execution capacity is exhausted",
        },
      });
      return;
    }

    activeExecutions += 1;
    try {
      await streamExecution(reply, handler, envelope.data, limits.executionTimeoutMs);
    } finally {
      activeExecutions -= 1;
    }
  });
}
