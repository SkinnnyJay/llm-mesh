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
  ENVELOPE_CLOCK_SKEW_MS,
  EnvelopeSchema,
  GRANT_CLOCK_SKEW_MS,
  MAX_ENVELOPE_LIFETIME_MS,
  MAX_GRANT_TTL_MS,
  buildSignableEnvelope,
  buildSignableGrant,
  canonicalBytes,
  canonicalGrantBytes,
  computePolicyDigest,
  type ChatRequestPayload,
  type Envelope,
  type SignedGrant,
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
  /**
   * Fleet roots this node trusts, as 64-hex Ed25519 public keys. Empty or
   * absent means grants are ignored and admission behaves exactly as it did
   * before they existed; non-empty means a sender other than this node must
   * present one. Keys rather than node ids on purpose — see ADR 0014.
   */
  trustedGrantRoots?: readonly string[];
  /**
   * Node ids this operator refuses outright. Beats any valid grant, and
   * applies whether or not grant enforcement is on (invariant 3).
   */
  deniedSenders?: readonly string[];
}

/**
 * Why this grant may not be honoured, or null when it may. Split out so the
 * ordering is readable: cheap structural checks first, the second Ed25519
 * verification last, and the lifetime bound ahead of the expiry check so an
 * over-long grant is refused as policy instead of reported as merely expired.
 */
async function refuseGrant(
  grant: SignedGrant | undefined,
  senderPublicKey: string,
  trustedRoots: readonly string[],
  now: number,
): Promise<PublicMeshError | null> {
  if (grant === undefined) {
    return publicError(MeshErrorCode.PolicyDeny, "no grant presented");
  }
  if (!trustedRoots.includes(grant.issuerPublicKey)) {
    return publicError(MeshErrorCode.PolicyDeny, "grant issuer is not a trusted root");
  }
  // The whole anti-theft property: a grant names the key that must have signed
  // the envelope carrying it, and the envelope signature already proved the
  // sender holds that key.
  if (grant.subjectPublicKey !== senderPublicKey) {
    return publicError(MeshErrorCode.PolicyDeny, "grant subject is not the sender");
  }
  if (grant.expiresAtMs - grant.issuedAtMs > MAX_GRANT_TTL_MS) {
    return publicError(MeshErrorCode.PolicyDeny, "grant lifetime exceeds the maximum");
  }
  if (now >= grant.expiresAtMs) {
    return publicError(MeshErrorCode.Expired, "grant expired");
  }
  // Not EXPIRED: a grant from the future is a clock problem, and calling it
  // expiry sends an operator off to renew something that is already fresh.
  if (now < grant.issuedAtMs - GRANT_CLOCK_SKEW_MS) {
    return publicError(MeshErrorCode.PolicyDeny, "grant is not yet valid");
  }

  const issuerKey = hexToBytes(grant.issuerPublicKey);
  const signature = hexToBytes(grant.signature);
  if (issuerKey === null || signature === null) {
    return publicError(MeshErrorCode.PolicyDeny, "invalid grant signature");
  }
  const verified = await verifyEd25519(
    issuerKey,
    canonicalGrantBytes(buildSignableGrant(grant)),
    signature,
  );
  return verified
    ? null
    : publicError(MeshErrorCode.PolicyDeny, "invalid grant signature");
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
  // Ahead of the expiry check, as for grants: an over-long envelope is a
  // policy refusal, not one that merely happens to have expired (ADR 0024).
  if (envelope.expiresAtMs - envelope.issuedAtMs > MAX_ENVELOPE_LIFETIME_MS) {
    return err(
      publicError(MeshErrorCode.PolicyDeny, "envelope lifetime exceeds the maximum"),
    );
  }
  if (envelope.expiresAtMs < now) {
    return err(publicError(MeshErrorCode.Expired, "envelope expired"));
  }
  // Every other signed record must expire after it is issued; so must this.
  // After the expiry check, so an envelope already past is still EXPIRED.
  if (envelope.expiresAtMs <= envelope.issuedAtMs) {
    return err(publicError(MeshErrorCode.PolicyDeny, "envelope expires before it is issued"));
  }
  // Not EXPIRED: an envelope from the future is a clock problem.
  if (now < envelope.issuedAtMs - ENVELOPE_CLOCK_SKEW_MS) {
    return err(publicError(MeshErrorCode.PolicyDeny, "envelope is not yet valid"));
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

  // Present by schema; still rejected here if it is not valid hex.
  const signature = hexToBytes(envelope.signature);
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

  // Invariant 3: an operator's local deny outranks every credential, and is
  // deliberately not conditional on grant enforcement being switched on — a
  // deny that did nothing until then would be the decorative control ADR 0005
  // refuses.
  if (options.deniedSenders?.includes(envelope.sender) === true) {
    return err(publicError(MeshErrorCode.PolicyDeny, "sender denied by local policy"));
  }

  // `sender === localNodeId` is a same-key proof — strictly stronger than a
  // delegated credential — so the node never issues itself one. Without this,
  // configuring roots would deny the operator's own CLI and every demo script.
  const trustedRoots = options.trustedGrantRoots ?? [];
  if (trustedRoots.length > 0 && envelope.sender !== localNodeId) {
    const refusal = await refuseGrant(
      envelope.grant,
      envelope.senderPublicKey,
      trustedRoots,
      now,
    );
    if (refusal !== null) return err(refusal);
  }

  if (envelope.payload.policy.localOnly && envelope.sender !== localNodeId) {
    return err(publicError(MeshErrorCode.PolicyDeny, "local-only policy denied"));
  }

  return ok(envelope);
}
