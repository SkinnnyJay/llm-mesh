import { z } from "zod";
import {
  MAX_TEXT_CHARS,
  NonEmptyStringSchema,
  PublicMeshErrorSchema,
  SequenceSchema,
  TimestampMsSchema,
} from "./schemas.js";

/** Long enough for any registry tag, short enough to keep in every record. */
export const MAX_MODEL_NAME_CHARS = 200;

const AcceptedEventSchema = z
  .object({
    requestId: NonEmptyStringSchema,
    sequence: SequenceSchema,
    type: z.literal("accepted"),
  })
  .strict();

const TokenEventSchema = z
  .object({
    requestId: NonEmptyStringSchema,
    sequence: SequenceSchema,
    type: z.literal("token"),
    text: z.string().max(MAX_TEXT_CHARS),
  })
  .strict();

const UsageEventSchema = z
  .object({
    requestId: NonEmptyStringSchema,
    sequence: SequenceSchema,
    type: z.literal("usage"),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    // Everything below is optional and present only when the model reported
    // it (ADR 0026). Absent means "not reported", which is not zero.
    /** Tokens a reasoning model spent thinking, when it counts them separately. */
    reasoningTokens: z.number().int().nonnegative().optional(),
    /** The model that answered, as the executor names it. */
    model: z.string().min(1).max(MAX_MODEL_NAME_CHARS).optional(),
    /** Time spent loading the model before this request could start. */
    loadMs: z.number().nonnegative().finite().optional(),
    /** Time spent reading the prompt. */
    promptMs: z.number().nonnegative().finite().optional(),
    /** Time spent generating output. */
    generateMs: z.number().nonnegative().finite().optional(),
    /** Cost the model's provider reported, in US dollars. Never an estimate. */
    costUsd: z.number().nonnegative().finite().optional(),
  })
  .strict();

const CheckpointEventSchema = z
  .object({
    requestId: NonEmptyStringSchema,
    sequence: SequenceSchema,
    type: z.literal("checkpoint"),
    checkpointDigest: NonEmptyStringSchema,
    createdAtMs: TimestampMsSchema,
  })
  .strict();

const CompletedEventSchema = z
  .object({
    requestId: NonEmptyStringSchema,
    sequence: SequenceSchema,
    type: z.literal("completed"),
  })
  .strict();

const FailedEventSchema = z
  .object({
    requestId: NonEmptyStringSchema,
    sequence: SequenceSchema,
    type: z.literal("failed"),
    error: PublicMeshErrorSchema,
  })
  .strict();

export const ExecutionEventSchema = z.discriminatedUnion("type", [
  AcceptedEventSchema,
  TokenEventSchema,
  UsageEventSchema,
  CheckpointEventSchema,
  CompletedEventSchema,
  FailedEventSchema,
]);

export type ExecutionEvent = z.infer<typeof ExecutionEventSchema>;

export type UsageEvent = Extract<ExecutionEvent, { type: "usage" }>;
