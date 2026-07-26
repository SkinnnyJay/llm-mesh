import { z } from "zod";
import { canonicalBytes } from "./canonical.js";
import {
  NonEmptyStringSchema,
  ProtocolSchema,
  SignatureSchema,
  TimestampMsSchema,
} from "./schemas.js";

const CheckpointMessageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: z.string().max(65536),
  })
  .strict();

const ConsumedMessageSchema = z
  .object({
    sender: NonEmptyStringSchema,
    messageId: NonEmptyStringSchema,
    expiresAtMs: TimestampMsSchema,
  })
  .strict();

export const SignableCheckpointSchema = z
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

export const SessionCheckpointSchema = SignableCheckpointSchema.extend({
  signature: SignatureSchema,
}).strict();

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
