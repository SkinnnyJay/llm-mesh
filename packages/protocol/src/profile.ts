import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import {
  NonEmptyStringSchema,
  ProtocolSchema,
  TimestampMsSchema,
} from "./schemas.js";
import { TrustProfileSchema } from "./schemas.js";

/**
 * What a node publishes about itself at `GET /v1/profile`: enough for an
 * operator or client to decide whether to talk to it, and nothing more.
 *
 * Every field is a *claim*. A verified signature proves the claim came from
 * the node id that owns `publicKey` and was not altered in flight; it does not
 * prove the node runs those executors, and `trustProfile` is the node's own
 * posture, not the fetcher's judgement. Local policy still wins.
 *
 * Executor and model names are bounded free-form strings rather than a closed
 * enum so a newer peer's profile stays parseable by an older reader.
 */
const NodeProfileFields = {
  protocol: ProtocolSchema,
  nodeId: NonEmptyStringSchema,
  /** Ed25519 public key the verifier re-derives `nodeId` from. */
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
    signature: z
      .string()
      .regex(/^[0-9a-f]{128}$/, "signature must be 128 lowercase hex chars"),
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
