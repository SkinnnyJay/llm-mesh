import { MAX_MODEL_NAME_CHARS } from "@mesh/protocol";

export interface OllamaChunk {
  content: string | null;
  error: string | null;
  done: boolean;
  usage: OllamaUsage | null;
}

interface OllamaUsage {
  inputTokens: number;
  outputTokens: number;
  model?: string;
  loadMs?: number;
  promptMs?: number;
  generateMs?: number;
}

export function parseChunk(line: string): OllamaChunk | null {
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
    typeof message?.content === "string" && message.content.length > 0 ? message.content : null;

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

function parseUsage(record: Record<string, unknown>): OllamaUsage | null {
  const inputTokens = count(record.prompt_eval_count);
  const outputTokens = count(record.eval_count);
  if (inputTokens === undefined && outputTokens === undefined) return null;
  const model =
    typeof record.model === "string" &&
    record.model.length > 0 &&
    record.model.length <= MAX_MODEL_NAME_CHARS
      ? record.model
      : undefined;
  const loadMs = millis(record.load_duration);
  const promptMs = millis(record.prompt_eval_duration);
  const generateMs = millis(record.eval_duration);
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(model === undefined ? {} : { model }),
    ...(loadMs === undefined ? {} : { loadMs }),
    ...(promptMs === undefined ? {} : { promptMs }),
    ...(generateMs === undefined ? {} : { generateMs }),
  };
}
