import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import {
  MAX_TEXT_CHARS,
  NonEmptyStringSchema,
  ProtocolSchema,
  CheckpointRoleSchema,
  MAX_SIGNATURE_HEX_CHARS,
  SignatureSchema,
  TimestampMsSchema,
} from "./schemas.js";

/**
 * A checkpoint must fit comfortably inside the HTTP transport's 1 MiB body
 * limit while leaving room for future envelope metadata. The same limit is
 * enforced by every transport through the shared schema.
 */
export const MAX_CHECKPOINT_BYTES = 512 * 1024;
/**
 * What a signature adds to the wire form: the hex signature itself, plus the
 * `,"signature":""` JSON around it with headroom. The signature half is taken
 * from the schema that bounds it, so raising that bound cannot silently break
 * this arithmetic.
 */
const SIGNATURE_JSON_OVERHEAD_BYTES = 32;
const MAX_SIGNATURE_FIELD_BYTES =
  MAX_SIGNATURE_HEX_CHARS + SIGNATURE_JSON_OVERHEAD_BYTES;
export const MAX_SIGNABLE_CHECKPOINT_BYTES =
  MAX_CHECKPOINT_BYTES - MAX_SIGNATURE_FIELD_BYTES;

function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function withinCheckpointByteLimit(value: unknown, limit: number): boolean {
  return jsonByteLength(value) <= limit;
}

const CheckpointMessageSchema = z
  .object({
    role: CheckpointRoleSchema,
    text: z.string().max(MAX_TEXT_CHARS),
  })
  .strict();

const ConsumedMessageSchema = z
  .object({
    sender: NonEmptyStringSchema,
    messageId: NonEmptyStringSchema,
    expiresAtMs: TimestampMsSchema,
  })
  .strict();

const SignableCheckpointFieldsSchema = z
  .object({
    protocol: ProtocolSchema,
    sessionId: NonEmptyStringSchema,
    version: z.number().int().positive(),
    policyDigest: NonEmptyStringSchema,
    recentMessages: z.array(CheckpointMessageSchema).max(1024),
    /**
     * Envelope ids this session already consumed. A node that rehydrates the
     * checkpoint seeds its replay memory from this list, so work acknowledged
     * on the dead node cannot be executed twice on the replacement.
     */
    consumedMessages: z.array(ConsumedMessageSchema).max(1024).default([]),
    updatedAtMs: TimestampMsSchema,
    issuerNodeId: NonEmptyStringSchema,
    issuerPublicKey: NonEmptyStringSchema,
  })
  .strict();

export const SignableCheckpointSchema = SignableCheckpointFieldsSchema.refine(
  (checkpoint) => withinCheckpointByteLimit(checkpoint, MAX_SIGNABLE_CHECKPOINT_BYTES),
  `signable checkpoint exceeds ${MAX_SIGNABLE_CHECKPOINT_BYTES} byte budget`,
);

export const SessionCheckpointSchema = SignableCheckpointFieldsSchema.extend({
  signature: SignatureSchema,
})
  .strict()
  // The binding bound, and the one that makes the pair round-trip: a signed
  // checkpoint this schema accepts must have a body its *signable* schema also
  // accepts. Checking only the total left an ~8 KB window in which a peer could
  // hand us a checkpoint we would rehydrate but could never have issued —
  // the signed form being looser than the signable one is backwards for a
  // record whose threat model names tampering.
  .refine(
    ({ signature: _signature, ...body }) =>
      withinCheckpointByteLimit(body, MAX_SIGNABLE_CHECKPOINT_BYTES),
    `checkpoint body exceeds ${MAX_SIGNABLE_CHECKPOINT_BYTES} byte budget`,
  )
  // Kept explicit because MAX_CHECKPOINT_BYTES is what the transports quote.
  .refine(
    (checkpoint) => withinCheckpointByteLimit(checkpoint, MAX_CHECKPOINT_BYTES),
    `checkpoint exceeds ${MAX_CHECKPOINT_BYTES} byte wire budget`,
  );

export type ConsumedMessage = z.infer<typeof ConsumedMessageSchema>;
export type SignableCheckpoint = z.infer<typeof SignableCheckpointSchema>;
export type SessionCheckpoint = z.infer<typeof SessionCheckpointSchema>;

export function buildSignableCheckpoint(
  checkpoint: SessionCheckpoint,
): SignableCheckpoint {
  const { signature: _signature, ...signableCheckpoint } = checkpoint;
  return signableCheckpoint;
}

export function canonicalCheckpointBytes(
  checkpoint: SignableCheckpoint,
): Uint8Array {
  return canonicalBytes(checkpoint);
}

export async function computeCheckpointDigest(
  checkpoint: SignableCheckpoint,
): Promise<string> {
  const digestBuffer = await crypto.subtle.digest(
    "SHA-256",
    canonicalCheckpointBytes(checkpoint),
  );

  return Array.from(new Uint8Array(digestBuffer), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
