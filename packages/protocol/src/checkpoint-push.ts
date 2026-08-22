import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import { canonicalCheckpointBytes } from "./checkpoint.js";
import type { SessionCheckpoint } from "./checkpoint.js";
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
 * fresh one. See ADR 0015.
 */
export const CHECKPOINT_PUSH_PROOF_TTL_MS = 60_000;

/**
 * Who handed this node a checkpoint, as distinct from who wrote it.
 * `verifyCheckpoint` answers the second question and only the second; a signed
 * document can be copied, and on a session this node has never seen there is
 * nothing else standing between a copied one and being adopted whole.
 *
 * The digest is of the checkpoint's canonical bytes, so a receiver recomputes
 * it from what it was actually handed and a proof cannot be moved onto a
 * different checkpoint.
 */
const ProofFields = {
  protocol: ProtocolSchema,
  type: z.literal("checkpoint-push"),
  sessionId: NonEmptyStringSchema,
  /** SHA-256 of `canonicalCheckpointBytes(checkpoint)`, lowercase hex. */
  checkpointDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "checkpointDigest must be 64 lowercase hex chars"),
  /** The deliverer. Not necessarily the issuer — a gateway pushes a peer's. */
  pusherPublicKey: PublicKeyHexSchema,
  nonce: NonEmptyStringSchema,
  issuedAtMs: TimestampMsSchema,
  expiresAtMs: TimestampMsSchema,
};

function livesForwards<T extends { issuedAtMs: number; expiresAtMs: number }>(
  proof: T,
): boolean {
  return proof.expiresAtMs > proof.issuedAtMs;
}

export const SignableCheckpointPushProofSchema = z
  .object(ProofFields)
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

export const CheckpointPushProofSchema = z
  .object({ ...ProofFields, signature: SignatureHexSchema })
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

export type SignableCheckpointPushProof = z.infer<
  typeof SignableCheckpointPushProofSchema
>;
export type CheckpointPushProof = z.infer<typeof CheckpointPushProofSchema>;

export function buildSignableCheckpointPushProof(
  proof: CheckpointPushProof,
): SignableCheckpointPushProof {
  const { signature: _signature, ...signable } = proof;
  return signable;
}

export function canonicalCheckpointPushProofBytes(
  proof: SignableCheckpointPushProof,
): Uint8Array {
  return canonicalBytes(proof);
}

/**
 * The digest a proof must carry for `checkpoint`. Derived from the same
 * canonical bytes the checkpoint's own signature covers, so the two cannot
 * disagree about which document is being described.
 */
export async function checkpointDigestHex(
  checkpoint: SessionCheckpoint,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    canonicalCheckpointBytes(checkpoint),
  );
  return Buffer.from(new Uint8Array(digest)).toString("hex");
}

/**
 * The replay-memory sender key push nonces are consumed under. A reserved,
 * non-derivable name: node ids are `node_` + hex, so nothing can collide with
 * this by presenting a public key.
 */
export const CHECKPOINT_PUSH_REPLAY_SENDER = "checkpoint-push";
