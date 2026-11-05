/**
 * The things an operator creates and edits through the admin API: the price
 * table, custom metrics, and alerts. Each has a schema, because each arrives
 * over HTTP and is stored as a document.
 */
import { z } from "zod";
import { DimensionSchema, evaluate, MeasureSchema, RollupFilterSchema } from "./query.js";
import { MINUTE_MS } from "./rollup.js";
import type { InteractionRecord, RollupRow } from "./types.js";

export const DOCUMENT_KEYS = {
  prices: "prices",
  metrics: "custom-metrics",
  alerts: "alerts",
  settings: "settings",
} as const;

const Money = z.number().nonnegative().finite();

/** US dollars per million tokens, for one model. */
export const ModelPriceSchema = z
  .object({
    inputPerMillion: Money,
    outputPerMillion: Money,
    reasoningPerMillion: Money.optional(),
  })
  .strict();

/**
 * Prices for models that report no cost of their own. Estimates from it are
 * labelled as estimates and never mixed with reported cost (ADR 0026).
 */
export const PriceTableSchema = z.record(z.string().min(1).max(200), ModelPriceSchema);

export type ModelPrice = z.infer<typeof ModelPriceSchema>;
export type PriceTable = z.infer<typeof PriceTableSchema>;

/** The estimated cost of a request from its model's price, or undefined without one. */
export function estimateCost(
  record: Pick<InteractionRecord, "model" | "inputTokens" | "outputTokens" | "reasoningTokens">,
  prices: PriceTable,
): number | undefined {
  if (record.model === undefined) return undefined;
  const price = prices[record.model];
  if (price === undefined) return undefined;
  if (record.inputTokens === undefined && record.outputTokens === undefined) return undefined;
  const perToken = (perMillion: number, tokens: number | undefined) =>
    ((tokens ?? 0) * perMillion) / 1_000_000;
  return (
    perToken(price.inputPerMillion, record.inputTokens) +
    perToken(price.outputPerMillion, record.outputTokens) +
    // A model without a reasoning price is charged its output price for
    // thinking, which is how providers that price them at all usually do.
    perToken(price.reasoningPerMillion ?? price.outputPerMillion, record.reasoningTokens)
  );
}

const Id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes");
const Name = z.string().min(1).max(120);

/**
 * A saved metric: one measure over the rows a filter selects, optionally split
 * by a dimension. "Reasoning tokens for model X from sender Y" is one of these.
 */
export const CustomMetricSchema = z
  .object({
    id: Id,
    name: Name,
    measure: MeasureSchema,
    filter: RollupFilterSchema.default({}),
    groupBy: DimensionSchema.optional(),
  })
  .strict();

export type CustomMetric = z.infer<typeof CustomMetricSchema>;

/** A threshold on a measure over a trailing window, which raises a banner while crossed. */
export const AlertRuleSchema = z
  .object({
    id: Id,
    name: Name,
    measure: MeasureSchema,
    filter: RollupFilterSchema.default({}),
    comparator: z.enum([">", "<"]),
    threshold: z.number().finite(),
    windowMinutes: z.number().int().min(1).max(24 * 60),
  })
  .strict();

export type AlertRule = z.infer<typeof AlertRuleSchema>;

export interface AlertState {
  rule: AlertRule;
  value: number;
  firing: boolean;
}

/** Whether a rule is crossed over the window ending now. */
export function evaluateAlert(
  rule: AlertRule,
  rows: readonly RollupRow[],
  nowMs: number,
): AlertState {
  const fromMs = nowMs - rule.windowMinutes * MINUTE_MS;
  const window = rows.filter((row) => row.bucketMs >= fromMs - row.widthMs + 1);
  const value = evaluate(window, rule.measure, rule.filter);
  const firing = rule.comparator === ">" ? value > rule.threshold : value < rule.threshold;
  return { rule, value, firing };
}
