import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import type { SessionCheckpoint } from "./checkpoint.js";
import { canonicalCheckpointBytes } from "./checkpoint.js";
import { DIGEST_ALGORITHM, EXPIRY_ORDER_MESSAGE } from "./limits.js";
import {
  NonEmptyStringSchema,
  ProtocolSchema,
  PublicKeyHexSchema,
  SignatureHexSchema,
  TimestampMsSchema,
} from "./schemas.js";

/**
 * How long a push proof is worth capturing. Short because it has no job beyond
 * covering one request: the pusher signs it immediately before sending, and a
 * receiver that has not been handed the checkpoint by then can be handed a
 * fresh one. See ADR 0017.
 */
export const CHECKPOINT_PUSH_PROOF_TTL_MS = 60_000;

const ProofFields = {
  protocol: ProtocolSchema,
  type: z.literal("checkpoint-push"),
  sessionId: NonEmptyStringSchema,
  checkpointDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "checkpointDigest must be 64 lowercase hex chars"),
  pusherPublicKey: PublicKeyHexSchema,
  nonce: NonEmptyStringSchema,
  issuedAtMs: TimestampMsSchema,
  expiresAtMs: TimestampMsSchema,
};

function livesForwards<T extends { issuedAtMs: number; expiresAtMs: number }>(proof: T): boolean {
  return proof.expiresAtMs > proof.issuedAtMs;
}

export const SignableCheckpointPushProofSchema = z
  .object(ProofFields)
  .strict()
  .refine(livesForwards, EXPIRY_ORDER_MESSAGE);

export const CheckpointPushProofSchema = z
  .object({ ...ProofFields, signature: SignatureHexSchema })
  .strict()
  .refine(livesForwards, EXPIRY_ORDER_MESSAGE);

export type SignableCheckpointPushProof = z.infer<typeof SignableCheckpointPushProofSchema>;
export type CheckpointPushProof = z.infer<typeof CheckpointPushProofSchema>;

export function buildSignableCheckpointPushProof(
  proof: CheckpointPushProof,
): SignableCheckpointPushProof {
  const { signature: _signature, ...signable } = proof;
  return signable;
}

export function canonicalCheckpointPushProofBytes(proof: SignableCheckpointPushProof): Uint8Array {
  return canonicalBytes(proof);
}

/**
 * The digest a proof must carry for `checkpoint`. Derived from the same
 * canonical bytes the checkpoint's own signature covers, so the two cannot
 * disagree about which document is being described.
 */
export async function checkpointDigestHex(checkpoint: SessionCheckpoint): Promise<string> {
  const digest = await crypto.subtle.digest(DIGEST_ALGORITHM, canonicalCheckpointBytes(checkpoint));
  return Buffer.from(new Uint8Array(digest)).toString("hex");
}

/**
 * The replay-memory sender key push nonces are consumed under. A reserved,
 * non-derivable name: node ids are `node_` + hex, so nothing can collide with
 * this by presenting a public key.
 */
export const CHECKPOINT_PUSH_REPLAY_SENDER = "checkpoint-push";
