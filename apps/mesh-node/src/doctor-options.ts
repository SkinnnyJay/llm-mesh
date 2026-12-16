import { DEFAULT_MAX_CONNECTIONS } from "@mesh/transport-http";
import { z } from "zod";

export const DoctorOptionsSchema = z
  .object({
    dataDir: z.string().min(1),
    url: z.string().url().optional(),
    requireManifest: z.string().min(1).optional(),
    /** File whose bytes are hashed and compared to the manifest's distSha256. */
    dist: z.string().min(1).optional(),
    /** Node ids this node would accept a checkpoint from; empty means anyone. */
    allowedIssuers: z.array(z.string().min(1)).default([]),
    /** Fleet roots this node trusts; empty means grants are not enforced. */
    trustedGrantRoots: z.array(z.string().min(1)).default([]),
    /** Optional grant file to check against those roots before an operator ships it. */
    grantFile: z.string().min(1).optional(),
    /** Whether this node demands proof of who delivered a checkpoint (ADR 0017). */
    requireCheckpointProof: z.boolean().default(false),
    /** Turn a missing or unverifiable attestation from a warning into a failure. */
    requireAttestation: z.boolean().default(false),
    /** When true, probe PATH for the cli-agent binary (default acpx) and report warn/ok. */
    checkCliAgent: z.boolean().default(false),
    /** Binary used for the optional cli-agent PATH probe. */
    cliAgentBinary: z.string().min(1).optional(),
    /**
     * The node's --max-connections, checked against the descriptor limit. A
     * string as config holds it, so a malformed value is a failed check rather
     * than a crash.
     */
    maxConnections: z.union([z.number(), z.string()]).default(DEFAULT_MAX_CONNECTIONS),
    /** Whether the node also runs libp2p, whose own cap adds sockets. */
    libp2p: z.boolean().default(false),
  })
  .strict();

export type DoctorOptions = z.input<typeof DoctorOptionsSchema>;

export type ParsedDoctorOptions = z.output<typeof DoctorOptionsSchema>;
