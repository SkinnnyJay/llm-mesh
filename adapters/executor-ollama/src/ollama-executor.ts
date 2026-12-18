import { MeshErrorCode } from "@mesh/domain";
import type { ExecutionEvent, Executor, ExecutorRequest } from "@mesh/node-core";
import type { CheckpointRole } from "@mesh/protocol";
import { reason } from "./ollama-reason.js";
import { createEventCursor, readOllamaStream } from "./ollama-stream.js";

export { MAX_OLLAMA_STREAM_BUFFER_BYTES } from "./ollama-stream.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_MODEL = "llama3.2";
const DEFAULT_TIMEOUT_MS = 120_000;

export interface OllamaExecutorOptions {
  baseUrl?: string;
  model?: string;
  fetch?: typeof globalThis.fetch;
  /** Cancels a request that is still running after this long. Defaults to 120 s, like the transports. */
  timeoutMs?: number;
}

function chatMessages(
  request: ExecutorRequest,
): readonly { role: CheckpointRole; content: string }[] {
  const prior = (request.history ?? []).map((message) => ({
    role: message.role,
    content: message.text,
  }));
  return [...prior, { role: "user", content: request.prompt }];
}

interface OllamaTarget {
  url: string;
  model: string;
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
}

function postChat(target: OllamaTarget, request: ExecutorRequest): Promise<Response> {
  // A model that stalls would otherwise hold the node's execution slot for as
  // long as the caller stays connected.
  const deadline = AbortSignal.timeout(target.timeoutMs);
  const signal =
    request.signal === undefined ? deadline : AbortSignal.any([request.signal, deadline]);
  return target.fetch(target.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: target.model,
      stream: true,
      messages: chatMessages(request),
    }),
    signal,
  });
}

async function* runChat(
  target: OllamaTarget,
  request: ExecutorRequest,
): AsyncIterable<ExecutionEvent> {
  const cursor = createEventCursor(request);
  if (cursor.isAborted()) {
    yield cursor.cancelled();
    return;
  }

  let response: Response;
  try {
    response = await postChat(target, request);
  } catch (error) {
    yield cursor.isAborted()
      ? cursor.cancelled()
      : cursor.failure(
          MeshErrorCode.ExecutorUnavailable,
          `ollama request failed: ${reason(error)}`,
        );
    return;
  }

  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    yield cursor.failure(
      MeshErrorCode.ExecutorUnavailable,
      `ollama responded with status ${response.status}`,
    );
    return;
  }

  yield cursor.accepted();
  yield* readOllamaStream(cursor, response.body);
}

export function createOllamaExecutor(options: OllamaExecutorOptions = {}): Executor {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const target: OllamaTarget = {
    url: `${baseUrl}/api/chat`,
    model: options.model ?? DEFAULT_MODEL,
    fetch: options.fetch ?? globalThis.fetch,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  return { execute: (request) => runChat(target, request) };
}
