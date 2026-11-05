import { MeshErrorCode, publicError } from "@mesh/domain";
import type { ExecutionEvent, Executor, ExecutorRequest } from "@mesh/node-core";
import { MAX_MODEL_NAME_CHARS, type CheckpointRole } from "@mesh/protocol";

const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_MODEL = "llama3.2";
const MAX_REASON_LENGTH = 200;
/** Reject a malformed NDJSON line before it can grow process memory without bound. */
export const MAX_OLLAMA_STREAM_BUFFER_BYTES = 256 * 1024;

export interface OllamaExecutorOptions {
  baseUrl?: string;
  model?: string;
  fetch?: typeof globalThis.fetch;
}

interface OllamaChunk {
  content: string | null;
  error: string | null;
  done: boolean;
  /** What the final chunk says about the run, when it says anything. */
  usage: OllamaUsage | null;
}

/** The usage fields Ollama reports on its final chunk, in event units. */
interface OllamaUsage {
  inputTokens: number;
  outputTokens: number;
  model?: string;
  loadMs?: number;
  promptMs?: number;
  generateMs?: number;
}

export function createOllamaExecutor(options: OllamaExecutorOptions = {}): Executor {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = options.model ?? DEFAULT_MODEL;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  return {
    async *execute(request: ExecutorRequest): AsyncIterable<ExecutionEvent> {
      const signal = request.signal;
      const isAborted = (): boolean => signal?.aborted ?? false;
      let sequence = 0;
      const failure = (code: MeshErrorCode, message: string): ExecutionEvent => ({
        requestId: request.requestId,
        sequence: sequence++,
        type: "failed",
        error: publicError(code, message),
      });
      const cancelled = (): ExecutionEvent =>
        failure(MeshErrorCode.Cancelled, "execution cancelled");

      if (isAborted()) {
        yield cancelled();
        return;
      }

      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/api/chat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model,
            stream: true,
            messages: chatMessages(request),
          }),
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        yield isAborted()
          ? cancelled()
          : failure(
              MeshErrorCode.ExecutorUnavailable,
              `ollama request failed: ${reason(error)}`,
            );
        return;
      }

      if (!response.ok || response.body === null) {
        await response.body?.cancel();
        yield failure(
          MeshErrorCode.ExecutorUnavailable,
          `ollama responded with status ${response.status}`,
        );
        return;
      }

      yield { requestId: request.requestId, sequence: sequence++, type: "accepted" };

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      try {
        while (true) {
          if (isAborted()) {
            yield cancelled();
            return;
          }

          let read: Awaited<ReturnType<typeof reader.read>>;
          try {
            read = await reader.read();
          } catch (error) {
            yield isAborted()
              ? cancelled()
              : failure(MeshErrorCode.Internal, `ollama stream failed: ${reason(error)}`);
            return;
          }

          // At end of stream, flush the decoder and treat the remainder as a
          // complete line. Dropping it reports success for a run the daemon
          // failed whenever its final line lacks a trailing newline.
          buffer += read.done
            ? decoder.decode()
            : decoder.decode(read.value, { stream: true });
          if (Buffer.byteLength(buffer, "utf8") > MAX_OLLAMA_STREAM_BUFFER_BYTES) {
            yield failure(
              MeshErrorCode.ResourceExceeded,
              "ollama stream buffer exceeded byte budget",
            );
            return;
          }
          const lines = buffer.split("\n");
          buffer = read.done ? "" : (lines.pop() ?? "");

          for (const line of lines) {
            if (isAborted()) {
              yield cancelled();
              return;
            }

            const chunk = parseChunk(line);
            if (chunk === null) {
              continue;
            }
            if (chunk.error !== null) {
              yield failure(
                MeshErrorCode.ExecutorUnavailable,
                `ollama reported an error: ${truncate(chunk.error)}`,
              );
              return;
            }
            if (chunk.content !== null) {
              yield {
                requestId: request.requestId,
                sequence: sequence++,
                type: "token",
                text: chunk.content,
              };
            }
            if (chunk.done) {
              if (chunk.usage !== null) {
                yield {
                  requestId: request.requestId,
                  sequence: sequence++,
                  type: "usage",
                  ...chunk.usage,
                };
              }
              yield { requestId: request.requestId, sequence: sequence++, type: "completed" };
              return;
            }
          }

          if (read.done) break;
        }

        yield { requestId: request.requestId, sequence: sequence++, type: "completed" };
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
  };
}

/**
 * Prior turns replace the model state a checkpoint cannot carry: the recent
 * window the node kept is replayed as chat messages before the new prompt.
 */
function chatMessages(
  request: ExecutorRequest,
): readonly { role: CheckpointRole; content: string }[] {
  const prior = (request.history ?? []).map((message) => ({
    role: message.role,
    content: message.text,
  }));
  return [...prior, { role: "user", content: request.prompt }];
}

function parseChunk(line: string): OllamaChunk | null {
  const trimmed = line.trim();
  if (trimmed === "") {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }

  const record = parsed as {
    message?: unknown;
    error?: unknown;
    done?: unknown;
  } & Record<string, unknown>;
  const message =
    typeof record.message === "object" && record.message !== null
      ? (record.message as { content?: unknown })
      : null;
  const content =
    typeof message?.content === "string" && message.content.length > 0
      ? message.content
      : null;

  const done = record.done === true;
  return {
    content,
    error: typeof record.error === "string" ? record.error : null,
    done,
    usage: done ? parseUsage(record) : null,
  };
}

const NANOS_PER_MS = 1_000_000;

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const millis = (nanos: unknown): number | undefined =>
  typeof nanos === "number" && Number.isFinite(nanos) && nanos >= 0
    ? nanos / NANOS_PER_MS
    : undefined;

/**
 * The model's own accounting from Ollama's final chunk (ADR 0026). Only what
 * Ollama reported is kept: a run that reports no token counts yields no usage
 * event at all, rather than one claiming zero. Ollama does not count thinking
 * tokens separately, so `reasoningTokens` is never set here.
 */
function parseUsage(record: Record<string, unknown>): OllamaUsage | null {
  const inputTokens = count(record["prompt_eval_count"]);
  const outputTokens = count(record["eval_count"]);
  if (inputTokens === undefined && outputTokens === undefined) return null;
  const model =
    typeof record["model"] === "string" &&
    record["model"].length > 0 &&
    record["model"].length <= MAX_MODEL_NAME_CHARS
      ? record["model"]
      : undefined;
  const loadMs = millis(record["load_duration"]);
  const promptMs = millis(record["prompt_eval_duration"]);
  const generateMs = millis(record["eval_duration"]);
  return {
    // A prompt served entirely from Ollama's cache reports no prompt count.
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(model === undefined ? {} : { model }),
    ...(loadMs === undefined ? {} : { loadMs }),
    ...(promptMs === undefined ? {} : { promptMs }),
    ...(generateMs === undefined ? {} : { generateMs }),
  };
}

/** Failure detail safe to surface: never derived from prompt or model output. */
function reason(error: unknown): string {
  if (error instanceof Error) {
    return truncate(error.message);
  }
  return "unknown error";
}

function truncate(value: string): string {
  return value.length > MAX_REASON_LENGTH ? `${value.slice(0, MAX_REASON_LENGTH)}…` : value;
}
