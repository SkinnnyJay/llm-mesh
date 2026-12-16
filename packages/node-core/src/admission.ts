import {
  err,
  MeshErrorCode,
  ok,
  type PublicMeshError,
  publicError,
  type Result,
} from "@mesh/domain";
import { deriveNodeIdFromPublicKey, type IdentityProvider, verifyEd25519 } from "@mesh/identity";
import {
  buildSignableEnvelope,
  buildSignableGrant,
  type ChatRequestPayload,
  ChatRequestPayloadSchema,
  canonicalBytes,
  canonicalGrantBytes,
  computePolicyDigest,
  ENVELOPE_CLOCK_SKEW_MS,
  type Envelope,
  EnvelopeSchema,
  GRANT_CLOCK_SKEW_MS,
  MAX_ENVELOPE_LIFETIME_MS,
  MAX_GRANT_TTL_MS,
  type SignedGrant,
} from "@mesh/protocol";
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
  if (grant.subjectPublicKey !== senderPublicKey) {
    return publicError(MeshErrorCode.PolicyDeny, "grant subject is not the sender");
  }
  if (grant.expiresAtMs - grant.issuedAtMs > MAX_GRANT_TTL_MS) {
    return publicError(MeshErrorCode.PolicyDeny, "grant lifetime exceeds the maximum");
  }
  if (now >= grant.expiresAtMs) {
    return publicError(MeshErrorCode.Expired, "grant expired");
  }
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
  return verified ? null : publicError(MeshErrorCode.PolicyDeny, "invalid grant signature");
}

function refuseLifetime(envelope: Envelope, now: number): PublicMeshError | null {
  if (envelope.expiresAtMs - envelope.issuedAtMs > MAX_ENVELOPE_LIFETIME_MS) {
    return publicError(MeshErrorCode.PolicyDeny, "envelope lifetime exceeds the maximum");
  }
  if (envelope.expiresAtMs < now) {
    return publicError(MeshErrorCode.Expired, "envelope expired");
  }
  if (envelope.expiresAtMs <= envelope.issuedAtMs) {
    return publicError(MeshErrorCode.PolicyDeny, "envelope expires before it is issued");
  }
  if (now < envelope.issuedAtMs - ENVELOPE_CLOCK_SKEW_MS) {
    return publicError(MeshErrorCode.PolicyDeny, "envelope is not yet valid");
  }
  return null;
}

/** Whether the key names the sender and signed these exact bytes. */
async function hasSenderSignature(wire: Envelope): Promise<boolean> {
  const publicKey = hexToBytes(wire.senderPublicKey);
  if (publicKey === null) return false;
  if ((await deriveNodeIdFromPublicKey(publicKey)) !== wire.sender) return false;
  const signature = hexToBytes(wire.signature);
  if (signature === null) return false;
  return verifyEd25519(publicKey, canonicalBytes(buildSignableEnvelope(wire)), signature);
}

/** Signature and digest, over the envelope exactly as it arrived. */
async function refuseAuthenticity(wire: Envelope): Promise<PublicMeshError | null> {
  // Signature and digest cover the envelope exactly as it arrived; parsing
  // fills in defaults (`sensitivity`) that the sender never signed or hashed.
  if (!(await hasSenderSignature(wire))) {
    return publicError(MeshErrorCode.InvalidSignature, "invalid envelope signature");
  }

  const { policy: wirePolicy } = wire.payload as {
    policy: unknown;
  };
  const expectedPolicyDigest = await computePolicyDigest(wirePolicy);
  if (expectedPolicyDigest !== wire.policyDigest) {
    return publicError(MeshErrorCode.SchemaInvalid, "policy digest mismatch");
  }
  return null;
}

async function refuseByLocalPolicy(
  envelope: AdmittedEnvelope,
  options: AdmissionOptions,
  now: number,
): Promise<PublicMeshError | null> {
  const localNodeId = await options.identity.getNodeId();

  // Invariant 3: an operator's local deny outranks every credential, and is
  // deliberately not conditional on grant enforcement being switched on — a
  // deny that did nothing until then would be the decorative control ADR 0005
  // refuses.
  if (options.deniedSenders?.includes(envelope.sender) === true) {
    return publicError(MeshErrorCode.PolicyDeny, "sender denied by local policy");
  }

  // `sender === localNodeId` is a same-key proof — strictly stronger than a
  // delegated credential — so the node never issues itself one. Without this,
  // configuring roots would deny the operator's own CLI and every demo script.
  const trustedRoots = options.trustedGrantRoots ?? [];
  if (trustedRoots.length > 0 && envelope.sender !== localNodeId) {
    const refusal = await refuseGrant(envelope.grant, envelope.senderPublicKey, trustedRoots, now);
    if (refusal !== null) return refusal;
  }

  if (envelope.payload.policy.localOnly && envelope.sender !== localNodeId) {
    return publicError(MeshErrorCode.PolicyDeny, "local-only policy denied");
  }
  return null;
}

function parseEnvelope(
  input: Envelope,
): Result<{ wire: Envelope; envelope: AdmittedEnvelope }, PublicMeshError> {
  const parsedEnvelope = EnvelopeSchema.safeParse(input);
  if (!parsedEnvelope.success) {
    return err(publicError(MeshErrorCode.SchemaInvalid, "invalid envelope"));
  }

  const parsedPayload = ChatRequestPayloadSchema.safeParse(parsedEnvelope.data.payload);
  if (!parsedPayload.success) {
    return err(publicError(MeshErrorCode.SchemaInvalid, "invalid chat payload"));
  }

  return ok({
    wire: parsedEnvelope.data,
    envelope: { ...parsedEnvelope.data, payload: parsedPayload.data },
  });
}

export async function admitEnvelope(
  envelopeInput: Envelope,
  options: AdmissionOptions,
): Promise<Result<AdmittedEnvelope, PublicMeshError>> {
  const parsed = parseEnvelope(envelopeInput);
  if (!parsed.ok) return parsed;
  const { wire, envelope } = parsed.value;

  const now = options.clock?.() ?? Date.now();
  const lifetime = refuseLifetime(envelope, now);
  if (lifetime !== null) return err(lifetime);

  if (!options.skipReplay) {
    const replayed = await options.replayMemory.has(envelope.sender, envelope.messageId, now);
    if (replayed) {
      return err(publicError(MeshErrorCode.Replay, "duplicate message id"));
    }
  }

  const refusal =
    (await refuseAuthenticity(wire)) ?? (await refuseByLocalPolicy(envelope, options, now));
  return refusal === null ? ok(envelope) : err(refusal);
}
