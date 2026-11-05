import { MeshErrorCode, publicError } from "@mesh/domain";
import type { Executor } from "@mesh/node-core";

export interface FakeExecutorOptions {
  /**
   * Report a `usage` event before completing, as a real model does (ADR 0026).
   * Counts are deterministic: one input token per prompt word, one output token
   * per token event, so a test can assert exact totals. Off by default so the
   * many tests that pin the exact event list are unaffected.
   */
  usage?: boolean;
  /** The model name the usage event reports. Defaults to `"fake"`. */
  model?: string;
}

export function createFakeExecutor(options: FakeExecutorOptions = {}): Executor {
  const model = options.model ?? "fake";
  return {
    async *execute(request) {
      let sequence = 0;
      const inputTokens = request.prompt.trim().split(/\s+/).filter(Boolean).length;
      const usage = (outputTokens: number) =>
        ({
          requestId: request.requestId,
          sequence: sequence++,
          type: "usage",
          inputTokens,
          outputTokens,
          model,
        }) as const;

      yield {
        requestId: request.requestId,
        sequence,
        type: "accepted",
      };
      sequence += 1;

      if (request.prompt === "PING!") {
        yield { requestId: request.requestId, sequence, type: "token", text: "PONG!" };
        sequence += 1;
        if (options.usage === true) yield usage(1);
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

      if (options.usage === true) yield usage(words.length);
      yield {
        requestId: request.requestId,
        sequence,
        type: "completed",
      };
    },
  };
}
