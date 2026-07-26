import { z } from "zod";
import {
  NonEmptyStringSchema,
  ProtocolSchema,
  SignatureSchema,
  TimestampMsSchema,
} from "./schemas.js";

export const EnvelopeSchema = z
  .object({
    protocol: ProtocolSchema,
    messageId: NonEmptyStringSchema,
    sender: NonEmptyStringSchema,
    senderPublicKey: NonEmptyStringSchema,
    payloadType: NonEmptyStringSchema,
    issuedAtMs: TimestampMsSchema,
    expiresAtMs: TimestampMsSchema,
    nonce: NonEmptyStringSchema,
    sessionId: NonEmptyStringSchema,
    requestId: NonEmptyStringSchema,
    policyDigest: NonEmptyStringSchema,
    payload: z.unknown(),
    signature: SignatureSchema.optional(),
  })
  .strict();

export const SignableEnvelopeSchema = EnvelopeSchema.omit({
  signature: true,
});

export type Envelope = z.infer<typeof EnvelopeSchema>;
export type SignableEnvelope = z.infer<typeof SignableEnvelopeSchema>;

export function buildSignableEnvelope(envelope: Envelope): SignableEnvelope {
  const { signature: _signature, ...signableEnvelope } = envelope;
  return signableEnvelope;
}
