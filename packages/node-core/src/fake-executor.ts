import { MeshErrorCode, publicError } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/protocol";
import type { Executor } from "./executor.js";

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

function promptWords(prompt: string): string[] {
  return prompt.trim().split(/\s+/).filter(Boolean);
}

type FakeRequest = Parameters<Executor["execute"]>[0];

async function* fakeStream(
  request: FakeRequest,
  model: string,
  reportUsage: boolean,
): AsyncIterable<ExecutionEvent> {
  const { requestId } = request;
  let sequence = 0;
  const words = promptWords(request.prompt);
  const usage = (outputTokens: number) =>
    ({
      requestId,
      sequence: sequence++,
      type: "usage",
      inputTokens: words.length,
      outputTokens,
      model,
    }) as const;
  const token = (text: string) =>
    ({ requestId, sequence: sequence++, type: "token", text }) as const;
  const cancelled = () =>
    ({
      requestId,
      sequence,
      type: "failed",
      error: publicError(MeshErrorCode.Cancelled, "execution cancelled"),
    }) as const;

  yield { requestId, sequence: sequence++, type: "accepted" };

  if (request.prompt === "PING!") {
    yield token("PONG!");
    if (reportUsage) yield usage(1);
    yield { requestId, sequence, type: "completed" };
    return;
  }

  for (const [i, word] of words.entries()) {
    if (request.signal?.aborted === true) {
      yield cancelled();
      return;
    }
    yield token(i === 0 ? word : ` ${word}`);
  }

  if (request.signal?.aborted === true) {
    yield cancelled();
    return;
  }

  if (reportUsage) yield usage(words.length);
  yield { requestId, sequence, type: "completed" };
}

export function createFakeExecutor(options: FakeExecutorOptions = {}): Executor {
  const model = options.model ?? "fake";
  return {
    execute: (request) => fakeStream(request, model, options.usage === true),
  };
}
