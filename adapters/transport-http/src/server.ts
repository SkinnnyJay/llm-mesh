import { fastifySSE, type SSEMessage } from "@fastify/sse";
import {
  EnvelopeSchema,
  type ExecutionEvent,
  type IncomingExecuteHandler,
} from "@mesh/protocol";
import Fastify from "fastify";

const BODY_LIMIT_BYTES = 1_048_576;

export interface HttpServer {
  readonly baseUrl: string;
  close(): Promise<void>;
}

export async function startHttpServer(
  handler: IncomingExecuteHandler,
  options: { host: string; port: number; nodeId?: string },
): Promise<HttpServer> {
  const app = Fastify({ bodyLimit: BODY_LIMIT_BYTES });
  await app.register(fastifySSE);

  const nodeId = options.nodeId ?? "unknown";
  app.get("/health", async () => ({ ok: true, nodeId }));

  app.post(
    "/v1/execute",
    { sse: { kind: "manual", heartbeat: false } },
    async (request, reply) => {
      const envelope = EnvelopeSchema.safeParse(request.body);
      if (!envelope.success) {
        await reply.code(400).send({
          error: {
            code: "INVALID_REQUEST",
            message: "envelope failed schema validation",
          },
        });
        return;
      }

      // Response "close" fires on normal completion and on premature client
      // disconnect; the handler is already done in the former case.
      const controller = new AbortController();
      reply.raw.on("close", () => controller.abort());
      const resumeFromSequence = parseSequence(reply.sse.lastEventId);

      await reply.sse.send(
        toSseMessages(
          handler(envelope.data, {
            signal: controller.signal,
            ...(resumeFromSequence === undefined ? {} : { resumeFromSequence }),
          }),
        ),
      );
    },
  );

  const baseUrl = await app.listen({ host: options.host, port: options.port });

  return {
    baseUrl,
    async close() {
      await app.close();
    },
  };
}

async function* toSseMessages(
  events: AsyncIterable<ExecutionEvent>,
): AsyncIterable<SSEMessage> {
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
