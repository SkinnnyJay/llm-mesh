import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import {
  MAX_CHALLENGE_CHARS,
  MAX_CLAIM_KEY_CHARS,
  MAX_CLAIM_VALUE_CHARS,
  MAX_CLAIMS,
} from "./limits.js";
import {
  NonEmptyStringSchema,
  ProtocolSchema,
  SignatureHexSchema,
  TimestampMsSchema,
} from "./schemas.js";

/**
 * How the evidence was produced. `software` is a self-report signed by the
 * node's own key: it proves who is speaking, not what is running. `tpm` and
 * `sgx` are reserved for hardware-rooted quotes (see ADR 0004); no backend
 * issues them yet.
 */
export const AttestationKindSchema = z.enum(["software", "tpm", "sgx"]);

export const AttestationClaimsSchema = z
  .record(z.string().min(1).max(MAX_CLAIM_KEY_CHARS), z.string().min(1).max(MAX_CLAIM_VALUE_CHARS))
  .refine((claims) => Object.keys(claims).length <= MAX_CLAIMS, `at most ${MAX_CLAIMS} claims`);

export const SignableAttestationEvidenceSchema = z
  .object({
    protocol: ProtocolSchema,
    kind: AttestationKindSchema,
    nodeId: NonEmptyStringSchema,
    /** Ed25519 public key the verifier re-derives `nodeId` from. */
    publicKey: z.string().regex(/^[0-9a-f]{64}$/, "publicKey must be 64 lowercase hex chars"),
    issuedAtMs: TimestampMsSchema,
    claims: AttestationClaimsSchema,
    /**
     * Caller-supplied nonce bound into the signature for challenge–response.
     * Absent on advisory evidence issued without a challenge (GET /v1/attestation).
     */
    challenge: z.string().min(1).max(MAX_CHALLENGE_CHARS).optional(),
  })
  .strict();

export const AttestationEvidenceSchema = SignableAttestationEvidenceSchema.extend({
  signature: SignatureHexSchema,
}).strict();

export type AttestationKind = z.infer<typeof AttestationKindSchema>;
export type AttestationClaims = z.infer<typeof AttestationClaimsSchema>;
export type SignableAttestationEvidence = z.infer<typeof SignableAttestationEvidenceSchema>;
export type AttestationEvidence = z.infer<typeof AttestationEvidenceSchema>;

/**
 * Extension point for attestation backends. `verify` takes `unknown` because
 * evidence arrives off the wire; each backend re-parses before trusting it.
 */
export interface AttestationProvider {
  issue(options?: { challenge?: string }): Promise<AttestationEvidence>;
  verify(
    evidence: unknown,
    options?: { expectedChallenge?: string; maxAgeMs?: number },
  ): Promise<boolean>;
}

export function buildSignableAttestationEvidence(
  evidence: AttestationEvidence,
): SignableAttestationEvidence {
  const { signature: _signature, ...signable } = evidence;
  return signable;
}

export function canonicalAttestationEvidenceBytes(
  evidence: SignableAttestationEvidence,
): Uint8Array {
  return canonicalBytes(evidence);
}
