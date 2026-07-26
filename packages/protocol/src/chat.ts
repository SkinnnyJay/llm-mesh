import { z } from "zod";

export const DataPolicySchema = z
  .object({
    localOnly: z.boolean(),
  })
  .strict();

export const ChatRequestPayloadSchema = z
  .object({
    prompt: z.string().min(1).max(65536),
    policy: DataPolicySchema,
  })
  .strict();

export type DataPolicy = z.infer<typeof DataPolicySchema>;
export type ChatRequestPayload = z.infer<typeof ChatRequestPayloadSchema>;
