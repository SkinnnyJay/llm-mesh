import { MAX_MODEL_NAME_CHARS, type UsageEvent } from "@mesh/protocol";

export type ReportedUsage = Omit<UsageEvent, "requestId" | "sequence" | "type">;

const tokenCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const amount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function pick<T>(
  record: Record<string, unknown>,
  keys: readonly string[],
  read: (value: unknown) => T | undefined,
): T | undefined {
  for (const key of keys) {
    const value = read(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function usageFrom(record: Record<string, unknown> | null): ReportedUsage | null {
  if (record === null) return null;
  const inputTokens = pick(record, ["inputTokens", "input_tokens"], tokenCount);
  const outputTokens = pick(record, ["outputTokens", "output_tokens"], tokenCount);
  if (inputTokens === undefined && outputTokens === undefined) return null;
  const reasoningTokens = pick(
    record,
    ["reasoningTokens", "reasoning_tokens", "thoughtTokens", "thought_tokens"],
    tokenCount,
  );
  const costUsd = pick(record, ["costUsd", "cost_usd", "totalCostUsd", "total_cost_usd"], amount);
  const rawModel = record.model;
  const model =
    typeof rawModel === "string" && rawModel.length > 0 && rawModel.length <= MAX_MODEL_NAME_CHARS
      ? rawModel
      : undefined;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(model === undefined ? {} : { model }),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
