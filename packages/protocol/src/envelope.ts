import { MS_PER_MINUTE } from "@mesh/domain";
import { z } from "zod";
import { SignedGrantSchema } from "./grant.js";
import {
  NonEmptyStringSchema,
  ProtocolSchema,
  PublicKeyHexSchema,
  SignatureHexSchema,
  TimestampMsSchema,
} from "./schemas.js";

/**
 * The longest an envelope may live, `expiresAtMs - issuedAtMs` (ADR 0024).
 * Replay memory must hold a message id until its envelope expires, so this is
 * what bounds it. Clients in this repository use 60 seconds.
 */
export const MAX_ENVELOPE_LIFETIME_MS = 10 * MS_PER_MINUTE;

/**
 * How far in the future `issuedAtMs` may be before an envelope is refused as
 * not yet valid. The same allowance grants get, for the same clock-drift
 * reason.
 */
export const ENVELOPE_CLOCK_SKEW_MS = 60_000;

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
    senderPublicKey: PublicKeyHexSchema,
    payloadType: NonEmptyStringSchema,
    issuedAtMs: TimestampMsSchema,
    expiresAtMs: TimestampMsSchema,
    nonce: NonEmptyStringSchema,
    sessionId: NonEmptyStringSchema,
    requestId: NonEmptyStringSchema,
    policyDigest: NonEmptyStringSchema,
    /**
     * The sender's capability grant, when it has one. Inside the signable
     * fields deliberately: the envelope signature then covers it, so a grant
     * cannot be stripped in flight, and admission's
     * `subjectPublicKey === senderPublicKey` check means one lifted off another
     * principal's envelope is inert.
     *
     * Optional, so JCS omits it for senders that carry none and the locked wire
     * goldens stay byte-identical.
     */
    grant: SignedGrantSchema.optional(),
    payload: z.unknown(),
  })
  .strict();

/**
 * A signed envelope. `signature` is required, so an unsigned envelope is refused
 * at parse, before the more expensive signature check.
 */
export const EnvelopeSchema = SignableEnvelopeSchema.extend({
  signature: SignatureHexSchema,
}).strict();

export type Envelope = z.infer<typeof EnvelopeSchema>;
export type SignableEnvelope = z.infer<typeof SignableEnvelopeSchema>;

export function buildSignableEnvelope(envelope: Envelope): SignableEnvelope {
  const { signature: _signature, ...signableEnvelope } = envelope;
  return signableEnvelope;
}
