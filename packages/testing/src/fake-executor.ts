import { MeshErrorCode, publicError } from "@mesh/domain";
import type { Executor } from "@mesh/node-core";

export function createFakeExecutor(): Executor {
  return {
    async *execute(request) {
      const words = request.prompt.trim().split(/\s+/).filter(Boolean);
      let sequence = 0;

      yield {
        requestId: request.requestId,
        sequence,
        type: "accepted",
      };
      sequence += 1;

      for (const word of words) {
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
          text: word,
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
