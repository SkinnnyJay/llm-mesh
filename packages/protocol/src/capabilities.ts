import { z } from "zod";

export const NodeCapabilitiesSchema = z
  .object({
    protocol: z.literal("mesh/1"),
    nodeId: z.string().min(1),
    executors: z.array(z.enum(["fake", "ollama"])).min(1),
    trustProfile: z.enum(["owned", "public"]).default("owned"),
  })
  .strict();

export type NodeCapabilities = z.infer<typeof NodeCapabilitiesSchema>;
