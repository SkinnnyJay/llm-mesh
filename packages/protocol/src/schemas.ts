import { MeshErrorCode } from "@mesh/domain";
import { z } from "zod";

const MAX_STRING_CHARS = 4096;

export const MESH_PROTOCOL = "mesh/1" as const;

export const ProtocolSchema = z.literal(MESH_PROTOCOL);

/**
 * The longest single piece of model-facing text the wire carries: a prompt, a
 * token event's text, or one transcript turn. Shared so the three cannot drift
 * apart and leave a turn that can be sent but not checkpointed.
 */
export const MAX_TEXT_CHARS = 65_536;

/** Highest bindable TCP port. */
export const MAX_PORT = 65_535;

export const NonEmptyStringSchema = z.string().min(1).max(MAX_STRING_CHARS);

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

/**
 * An Ed25519 signature as lowercase hex: exactly 64 bytes, so exactly 128
 * characters. The exact length is load-bearing — `Buffer.from(value, "hex")`
 * silently drops a trailing odd nibble, so a looser bound lets two different
 * strings decode to the same signature.
 */
export const ED25519_SIGNATURE_HEX_CHARS = 128;
export const SignatureHexSchema = z
  .string()
  .regex(
    new RegExp(`^[0-9a-f]{${ED25519_SIGNATURE_HEX_CHARS}}$`),
    `must be ${ED25519_SIGNATURE_HEX_CHARS} lowercase hex chars`,
  );

/**
 * An Ed25519 public key as lowercase hex: 32 bytes, 64 characters. Same
 * reasoning as the signature above.
 */
export const ED25519_PUBLIC_KEY_HEX_CHARS = 64;
export const PublicKeyHexSchema = z
  .string()
  .regex(
    new RegExp(`^[0-9a-f]{${ED25519_PUBLIC_KEY_HEX_CHARS}}$`),
    `must be ${ED25519_PUBLIC_KEY_HEX_CHARS} lowercase hex chars`,
  );

/** Hex signature length cap; checkpoint's wire budget is derived from it. */
export const MAX_SIGNATURE_HEX_CHARS = 8192;

export const SignatureSchema = z.string().min(1).max(MAX_SIGNATURE_HEX_CHARS);

export const MeshErrorCodeSchema = z.enum(
  Object.values(MeshErrorCode) as [MeshErrorCode, ...MeshErrorCode[]],
);

export const PublicMeshErrorSchema = z
  .object({
    code: MeshErrorCodeSchema,
    message: z.string().min(1).max(MAX_STRING_CHARS),
  })
  .strict();
