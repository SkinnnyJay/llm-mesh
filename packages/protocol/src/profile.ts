import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import {
  NonEmptyStringSchema,
  ProtocolSchema,
  TimestampMsSchema,
} from "./schemas.js";
import { TrustProfileSchema } from "./schemas.js";
import { SignatureHexSchema } from "./schemas.js";

const NodeProfileFields = {
  protocol: ProtocolSchema,
  nodeId: NonEmptyStringSchema,
  publicKey: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "publicKey must be 64 lowercase hex chars"),
  trustProfile: TrustProfileSchema,
  executors: z.array(z.string().min(1).max(64)).min(1).max(16),
  models: z.array(z.string().min(1).max(128)).max(32).optional(),
  issuedAtMs: TimestampMsSchema,
  expiresAtMs: TimestampMsSchema,
};

function livesForwards<T extends { issuedAtMs: number; expiresAtMs: number }>(
  profile: T,
): boolean {
  return profile.expiresAtMs > profile.issuedAtMs;
}

export const SignableNodeProfileSchema = z
  .object(NodeProfileFields)
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

export const SignedNodeProfileSchema = z
  .object({
    ...NodeProfileFields,
    signature: SignatureHexSchema,
  })
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

export type SignableNodeProfile = z.infer<typeof SignableNodeProfileSchema>;
export type SignedNodeProfile = z.infer<typeof SignedNodeProfileSchema>;

export function buildSignableNodeProfile(
  profile: SignedNodeProfile,
): SignableNodeProfile {
  const { signature: _signature, ...signable } = profile;
  return signable;
}

export function canonicalNodeProfileBytes(
  profile: SignableNodeProfile,
): Uint8Array {
  return canonicalBytes(profile);
}
