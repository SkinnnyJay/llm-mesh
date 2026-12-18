import { BYTES_PER_KIB } from "@mesh/domain";
import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import { DIGEST_ALGORITHM } from "./limits.js";
import {
  CheckpointRoleSchema,
  MAX_SIGNATURE_HEX_CHARS,
  MAX_TEXT_CHARS,
  NonEmptyStringSchema,
  ProtocolSchema,
  SignatureSchema,
  TimestampMsSchema,
} from "./schemas.js";

const MAX_CHECKPOINT_MESSAGES = 1024;
const HEX_RADIX = 16;
const HEX_CHARS_PER_BYTE = 2;

/**
 * A checkpoint must fit comfortably inside the HTTP transport's 1 MiB body
 * limit while leaving room for future envelope metadata. The same limit is
 * enforced by every transport through the shared schema.
 */
const MAX_CHECKPOINT_KIB = 512;
export const MAX_CHECKPOINT_BYTES = MAX_CHECKPOINT_KIB * BYTES_PER_KIB;
const SIGNATURE_JSON_OVERHEAD_BYTES = 32;
const MAX_SIGNATURE_FIELD_BYTES = MAX_SIGNATURE_HEX_CHARS + SIGNATURE_JSON_OVERHEAD_BYTES;
export const MAX_SIGNABLE_CHECKPOINT_BYTES = MAX_CHECKPOINT_BYTES - MAX_SIGNATURE_FIELD_BYTES;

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
    recentMessages: z.array(CheckpointMessageSchema).max(MAX_CHECKPOINT_MESSAGES),
    consumedMessages: z.array(ConsumedMessageSchema).max(MAX_CHECKPOINT_MESSAGES).default([]),
    updatedAtMs: TimestampMsSchema,
    issuerNodeId: NonEmptyStringSchema,
    issuerPublicKey: NonEmptyStringSchema,
    /** The sender that opened the session. Only that sender may continue it. */
    ownerNodeId: NonEmptyStringSchema.optional(),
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
  // Bounds the body as well as the whole, so every signed checkpoint this schema
  // accepts also satisfies the signable schema and could have been issued.
  .refine(
    ({ signature: _signature, ...body }) =>
      withinCheckpointByteLimit(body, MAX_SIGNABLE_CHECKPOINT_BYTES),
    `checkpoint body exceeds ${MAX_SIGNABLE_CHECKPOINT_BYTES} byte budget`,
  )
  .refine(
    (checkpoint) => withinCheckpointByteLimit(checkpoint, MAX_CHECKPOINT_BYTES),
    `checkpoint exceeds ${MAX_CHECKPOINT_BYTES} byte wire budget`,
  );

export type ConsumedMessage = z.infer<typeof ConsumedMessageSchema>;
export type SignableCheckpoint = z.infer<typeof SignableCheckpointSchema>;
export type SessionCheckpoint = z.infer<typeof SessionCheckpointSchema>;

export function buildSignableCheckpoint(checkpoint: SessionCheckpoint): SignableCheckpoint {
  const { signature: _signature, ...signableCheckpoint } = checkpoint;
  return signableCheckpoint;
}

export function canonicalCheckpointBytes(checkpoint: SignableCheckpoint): Uint8Array {
  return canonicalBytes(checkpoint);
}

export async function computeCheckpointDigest(checkpoint: SignableCheckpoint): Promise<string> {
  const digestBuffer = await crypto.subtle.digest(
    DIGEST_ALGORITHM,
    canonicalCheckpointBytes(checkpoint),
  );

  return Array.from(new Uint8Array(digestBuffer), (byte) =>
    byte.toString(HEX_RADIX).padStart(HEX_CHARS_PER_BYTE, "0"),
  ).join("");
}
