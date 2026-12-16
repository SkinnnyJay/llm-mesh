import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import {
  EXPIRY_ORDER_MESSAGE,
  MAX_ADVERTISED_EXECUTORS,
  MAX_ADVERTISED_MODEL_NAME_CHARS,
  MAX_ADVERTISED_MODELS,
  MAX_EXECUTOR_NAME_CHARS,
} from "./limits.js";
import {
  NonEmptyStringSchema,
  ProtocolSchema,
  SignatureHexSchema,
  TimestampMsSchema,
  TrustProfileSchema,
} from "./schemas.js";

const NodeProfileFields = {
  protocol: ProtocolSchema,
  nodeId: NonEmptyStringSchema,
  publicKey: z.string().regex(/^[0-9a-f]{64}$/, "publicKey must be 64 lowercase hex chars"),
  trustProfile: TrustProfileSchema,
  executors: z
    .array(z.string().min(1).max(MAX_EXECUTOR_NAME_CHARS))
    .min(1)
    .max(MAX_ADVERTISED_EXECUTORS),
  models: z
    .array(z.string().min(1).max(MAX_ADVERTISED_MODEL_NAME_CHARS))
    .max(MAX_ADVERTISED_MODELS)
    .optional(),
  issuedAtMs: TimestampMsSchema,
  expiresAtMs: TimestampMsSchema,
};

function livesForwards<T extends { issuedAtMs: number; expiresAtMs: number }>(profile: T): boolean {
  return profile.expiresAtMs > profile.issuedAtMs;
}

export const SignableNodeProfileSchema = z
  .object(NodeProfileFields)
  .strict()
  .refine(livesForwards, EXPIRY_ORDER_MESSAGE);

export const SignedNodeProfileSchema = z
  .object({
    ...NodeProfileFields,
    signature: SignatureHexSchema,
  })
  .strict()
  .refine(livesForwards, EXPIRY_ORDER_MESSAGE);

export type SignableNodeProfile = z.infer<typeof SignableNodeProfileSchema>;
export type SignedNodeProfile = z.infer<typeof SignedNodeProfileSchema>;

export function buildSignableNodeProfile(profile: SignedNodeProfile): SignableNodeProfile {
  const { signature: _signature, ...signable } = profile;
  return signable;
}

export function canonicalNodeProfileBytes(profile: SignableNodeProfile): Uint8Array {
  return canonicalBytes(profile);
}
