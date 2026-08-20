import {
  MeshErrorCode,
  err,
  ok,
  publicError,
  type PublicMeshError,
  type Result,
} from "@mesh/domain";
import {
  ChatRequestPayloadSchema,
  EnvelopeSchema,
  buildSignableEnvelope,
  canonicalBytes,
  computePolicyDigest,
  type ChatRequestPayload,
  type Envelope,
} from "@mesh/protocol";
import {
  deriveNodeIdFromPublicKey,
  verifyEd25519,
  type IdentityProvider,
} from "@mesh/identity";
import { hexToBytes } from "./hex.js";
import type { ReplayMemory } from "./replay-memory.js";

export interface AdmittedEnvelope extends Envelope {
  payload: ChatRequestPayload;
}

export interface AdmissionOptions {
  identity: IdentityProvider;
  replayMemory: ReplayMemory;
  /**
   * When `true`, the replay-memory check is bypassed for this message.
   *
   * **Only** set this when the caller holds a `resumeFromSequence` cursor
   * AND already has cached events for that `requestId` in its local
   * in-process history.  Signature verification is **never** skipped
   * regardless of this flag.  History is populated only after the executor
   * completes (post-completion resume), never mid-stream.
   */
  skipReplay?: boolean;
  clock?: () => number;
}

export async function admitEnvelope(
  envelopeInput: Envelope,
  options: AdmissionOptions,
): Promise<Result<AdmittedEnvelope, PublicMeshError>> {
  const parsedEnvelope = EnvelopeSchema.safeParse(envelopeInput);
  if (!parsedEnvelope.success) {
    return err(
      publicError(MeshErrorCode.SchemaInvalid, "invalid envelope"),
    );
  }

  const parsedPayload = ChatRequestPayloadSchema.safeParse(
    parsedEnvelope.data.payload,
  );
  if (!parsedPayload.success) {
    return err(
      publicError(MeshErrorCode.SchemaInvalid, "invalid chat payload"),
    );
  }

  const envelope = {
    ...parsedEnvelope.data,
    payload: parsedPayload.data,
  } satisfies AdmittedEnvelope;

  const now = options.clock?.() ?? Date.now();
  if (envelope.expiresAtMs < now) {
    return err(publicError(MeshErrorCode.Expired, "envelope expired"));
  }

  if (!options.skipReplay) {
    const replayed = await options.replayMemory.has(
      envelope.sender,
      envelope.messageId,
      now,
    );
    if (replayed) {
      return err(publicError(MeshErrorCode.Replay, "duplicate message id"));
    }
  }

  const publicKey = hexToBytes(envelope.senderPublicKey);
  if (publicKey === null) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "invalid envelope signature"),
    );
  }

  const senderNodeId = await deriveNodeIdFromPublicKey(publicKey);
  if (senderNodeId !== envelope.sender) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "invalid envelope signature"),
    );
  }

  // Envelope.signature is optional on the schema, so an unsigned envelope is
  // representable on the wire and must be refused here rather than at parse.
  const signature =
    envelope.signature === undefined ? null : hexToBytes(envelope.signature);
  if (signature === null) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "invalid envelope signature"),
    );
  }

  // Signature and digest cover the envelope exactly as it arrived; parsing
  // fills in defaults (`sensitivity`) that the sender never signed or hashed.
  const verified = await verifyEd25519(
    publicKey,
    canonicalBytes(buildSignableEnvelope(parsedEnvelope.data)),
    signature,
  );
  if (!verified) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "invalid envelope signature"),
    );
  }

  const { policy: wirePolicy } = parsedEnvelope.data.payload as {
    policy: unknown;
  };
  const expectedPolicyDigest = await computePolicyDigest(wirePolicy);
  if (expectedPolicyDigest !== envelope.policyDigest) {
    return err(
      publicError(MeshErrorCode.SchemaInvalid, "policy digest mismatch"),
    );
  }

  const localNodeId = await options.identity.getNodeId();
  if (envelope.payload.policy.localOnly && envelope.sender !== localNodeId) {
    return err(publicError(MeshErrorCode.PolicyDeny, "local-only policy denied"));
  }

  return ok(envelope);
}
