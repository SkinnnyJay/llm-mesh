import { z } from "zod";
import {
  NonEmptyStringSchema,
  ProtocolSchema,
  SignatureSchema,
  TimestampMsSchema,
} from "./schemas.js";

/**
 * The envelope as it is signed and hashed. Declared first, like every other
 * signed record in this package (checkpoint, attestation, profile), so the
 * type a producer needs can be built without first building a signed one.
 */
export const SignableEnvelopeSchema = z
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
  })
  .strict();

/**
 * A signed envelope. `signature` is required: an unsigned envelope is not an
 * envelope, and making it representable meant every producer carried a
 * placeholder and admission had to re-check at runtime what the schema should
 * have refused at parse — which is also the cheaper rejection (CLAUDE.md
 * admission order puts parse ahead of signature).
 */
export const EnvelopeSchema = SignableEnvelopeSchema.extend({
  signature: SignatureSchema,
}).strict();

export type Envelope = z.infer<typeof EnvelopeSchema>;
export type SignableEnvelope = z.infer<typeof SignableEnvelopeSchema>;

export function buildSignableEnvelope(envelope: Envelope): SignableEnvelope {
  const { signature: _signature, ...signableEnvelope } = envelope;
  return signableEnvelope;
}
