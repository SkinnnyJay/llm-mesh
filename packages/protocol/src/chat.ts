import { z } from "zod";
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
  })
  .strict();

// The declared policy as it travels on the wire: `sensitivity` is optional and
// only filled in by parsing, so senders that predate it still hash what they sent.
export type DataPolicy = z.input<typeof DataPolicySchema>;
export type ChatRequestPayload = z.infer<typeof ChatRequestPayloadSchema>;
