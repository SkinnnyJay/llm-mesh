import { MeshErrorCode } from "@mesh/domain";
import { z } from "zod";

export const MESH_PROTOCOL = "mesh/1" as const;

export const ProtocolSchema = z.literal(MESH_PROTOCOL);

export const NonEmptyStringSchema = z.string().min(1).max(4096);

export const TimestampMsSchema = z.number().int().nonnegative();

export const SequenceSchema = z.number().int().nonnegative();

/**
 * Whether a peer is one this operator owns or a stranger the mesh merely knows
 * about. The distinction is what keeps private work off public nodes
 * (invariant 4), so the value set lives here, with the wire, rather than being
 * spelled out again by every package that reads it.
 */
export const TRUST_PROFILES = ["owned", "public"] as const;
export const TrustProfileSchema = z.enum(TRUST_PROFILES);
export type TrustProfile = (typeof TRUST_PROFILES)[number];

/** What a peer is treated as when it does not say. Deliberately the safe one. */
export const DEFAULT_TRUST_PROFILE: TrustProfile = "owned";

/** Who spoke a turn in a checkpoint transcript. */
export const CHECKPOINT_ROLES = ["user", "assistant"] as const;
export const CheckpointRoleSchema = z.enum(CHECKPOINT_ROLES);
export type CheckpointRole = (typeof CHECKPOINT_ROLES)[number];

/** Hex signature length cap; checkpoint's wire budget is derived from it. */
export const MAX_SIGNATURE_HEX_CHARS = 8192;

export const SignatureSchema = z.string().min(1).max(MAX_SIGNATURE_HEX_CHARS);

export const MeshErrorCodeSchema = z.enum(
  Object.values(MeshErrorCode) as [MeshErrorCode, ...MeshErrorCode[]],
);

export const PublicMeshErrorSchema = z
  .object({
    code: MeshErrorCodeSchema,
    message: z.string().min(1).max(4096),
  })
  .strict();
