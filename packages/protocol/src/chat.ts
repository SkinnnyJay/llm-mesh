import { z } from "zod";
import { MAX_EXECUTOR_NAME_CHARS } from "./limits.js";
import { MAX_TEXT_CHARS } from "./schemas.js";

export const DataPolicySchema = z
  .object({
    localOnly: z.boolean(),
    sensitivity: z.enum(["normal", "private"]).default("normal"),
  })
  .strict();

export const ChatRequestPayloadSchema = z
  .object({
    prompt: z.string().min(1).max(MAX_TEXT_CHARS),
    policy: DataPolicySchema,
    /**
     * Which executor kind the sender wants (ADR 0019). Inside the signed
     * payload so the envelope signature covers it and a peer in the path
     * cannot redirect a prompt to a different executor. `policyDigest` covers
     * only `payload.policy`, not this field.
     *
     * Absent means the node's default, which is never a tool-executing
     * executor: reaching one is always something a request asked for.
     */
    executor: z.string().min(1).max(MAX_EXECUTOR_NAME_CHARS).optional(),
  })
  .strict();

export type DataPolicy = z.input<typeof DataPolicySchema>;
export type ChatRequestPayload = z.infer<typeof ChatRequestPayloadSchema>;
