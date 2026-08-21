import { z } from "zod";
import {
  MAX_TEXT_CHARS,
  NonEmptyStringSchema,
  PublicMeshErrorSchema,
  SequenceSchema,
  TimestampMsSchema,
} from "./schemas.js";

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
