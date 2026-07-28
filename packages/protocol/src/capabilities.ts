import { z } from "zod";

export const NodeCapabilitiesSchema = z
  .object({
    protocol: z.literal("mesh/1"),
    nodeId: z.string().min(1),
    executors: z.array(z.enum(["fake", "ollama", "cli-agent"])).min(1),
    trustProfile: z.enum(["owned", "public"]).default("owned"),
    /**
     * True when at least one configured executor can invoke tools (file I/O,
     * shell commands). Peers that advertise this must gate non-owned senders
     * before accepting work. Claims ≠ facts — local policy still wins.
     */
    toolExecuting: z.boolean().optional(),
  })
  .strict();

export type NodeCapabilities = z.infer<typeof NodeCapabilitiesSchema>;
