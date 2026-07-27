import { MeshErrorCode, publicError } from "@mesh/domain";
import type { Executor } from "@mesh/node-core";

export function createFakeExecutor(): Executor {
  return {
    async *execute(request) {
      let sequence = 0;

      yield {
        requestId: request.requestId,
        sequence,
        type: "accepted",
      };
      sequence += 1;

      if (request.prompt === "PING!") {
        yield { requestId: request.requestId, sequence, type: "token", text: "PONG!" };
        sequence += 1;
        yield { requestId: request.requestId, sequence, type: "completed" };
        return;
      }

      const words = request.prompt.trim().split(/\s+/).filter(Boolean);
      for (const [i, word] of words.entries()) {
        if (request.signal?.aborted === true) {
          yield {
            requestId: request.requestId,
            sequence,
            type: "failed",
            error: publicError(MeshErrorCode.Cancelled, "execution cancelled"),
          };
          return;
        }

        yield {
          requestId: request.requestId,
          sequence,
          type: "token",
          text: i === 0 ? word : ` ${word}`,
        };
        sequence += 1;
      }

      if (request.signal?.aborted === true) {
        yield {
          requestId: request.requestId,
          sequence,
          type: "failed",
          error: publicError(MeshErrorCode.Cancelled, "execution cancelled"),
        };
        return;
      }

      yield {
        requestId: request.requestId,
        sequence,
        type: "completed",
      };
    },
  };
}
