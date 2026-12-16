import { MS_PER_MINUTE } from "@mesh/domain";
import { deriveNodeIdFromPublicKey, type IdentityProvider, verifyEd25519 } from "@mesh/identity";
import {
  AttestationClaimsSchema,
  AttestationEvidenceSchema,
  type AttestationProvider,
  buildSignableAttestationEvidence,
  canonicalAttestationEvidenceBytes,
  MESH_PROTOCOL,
  SignableAttestationEvidenceSchema,
} from "@mesh/protocol";
import { z } from "zod";

const DEFAULT_MAX_REPLAY_ENTRIES = 4_096;
const DEFAULT_REPLAY_WINDOW_MINUTES = 5;
const DEFAULT_REPLAY_WINDOW_MS = DEFAULT_REPLAY_WINDOW_MINUTES * MS_PER_MINUTE;

const SoftwareAttestationOptionsSchema = z
  .object({
    identity: z
      .custom<IdentityProvider>(
        (value) => typeof value === "object" && value !== null,
        "identity must be an IdentityProvider",
      )
      .optional(),
    claims: AttestationClaimsSchema.default({}),
    maxReplayEntries: z.number().int().positive().default(DEFAULT_MAX_REPLAY_ENTRIES),
  })
  .strict();

export type SoftwareAttestationOptions = z.input<typeof SoftwareAttestationOptionsSchema>;

function replayKey(nodeId: string, challenge: string): string {
  return `${nodeId}:${challenge}`;
}

type Evidence = z.output<typeof AttestationEvidenceSchema>;
type VerifyOptions = Parameters<AttestationProvider["verify"]>[1];

/**
 * Replay guard: a (nodeId, challenge) pair may only PASS verification once.
 * Advisory evidence carries no challenge and is not replay-tracked. The reject
 * is cheap so it stays ahead of the signature check; the *record* happens only
 * after the evidence authenticates, or a forged copy submitted first would burn
 * the pair for the genuine one and 4096 forgeries would fail-closed every
 * challenge for the TTL.
 */
function createReplayGuard(maxEntries: number) {
  const seen = new Map<string, number>();
  return {
    has(key: string, nowMs: number): boolean {
      for (const [other, expiry] of seen) {
        if (expiry <= nowMs) seen.delete(other);
      }
      return seen.has(key);
    },
    /** False when the guard is full, which fails the verification closed. */
    record(key: string, expiresAtMs: number): boolean {
      if (seen.size >= maxEntries) return false;
      seen.set(key, expiresAtMs);
      return true;
    },
  };
}

function meetsExpectations(evidence: Evidence, options: VerifyOptions): boolean {
  if (options?.expectedChallenge !== undefined) {
    if (evidence.challenge !== options.expectedChallenge) return false;
  }
  if (options?.maxAgeMs !== undefined) {
    if (Date.now() - evidence.issuedAtMs > options.maxAgeMs) return false;
  }
  return true;
}

async function isAuthentic(evidence: Evidence): Promise<boolean> {
  const publicKey = Buffer.from(evidence.publicKey, "hex");
  if ((await deriveNodeIdFromPublicKey(publicKey)) !== evidence.nodeId) {
    return false;
  }
  return verifyEd25519(
    publicKey,
    canonicalAttestationEvidenceBytes(buildSignableAttestationEvidence(evidence)),
    Buffer.from(evidence.signature, "hex"),
  );
}

async function signSelfReport(
  identity: IdentityProvider,
  claims: Record<string, string>,
  challenge: string | undefined,
) {
  const signable = SignableAttestationEvidenceSchema.parse({
    protocol: MESH_PROTOCOL,
    kind: "software",
    nodeId: await identity.getNodeId(),
    publicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
    issuedAtMs: Date.now(),
    claims: {
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      ...claims,
    },
    ...(challenge !== undefined ? { challenge } : {}),
  });
  const signature = await identity.sign(canonicalAttestationEvidenceBytes(signable));

  return { ...signable, signature: Buffer.from(signature).toString("hex") };
}

async function verifyEvidence(
  input: unknown,
  options: VerifyOptions,
  guard: ReturnType<typeof createReplayGuard>,
): Promise<boolean> {
  const parsed = AttestationEvidenceSchema.safeParse(input);
  if (!parsed.success || parsed.data.kind !== "software") return false;
  const evidence = parsed.data;
  if (!meetsExpectations(evidence, options)) return false;

  const nowMs = Date.now();
  const replay =
    evidence.challenge === undefined ? undefined : replayKey(evidence.nodeId, evidence.challenge);
  if (replay !== undefined && guard.has(replay, nowMs)) return false;

  if (!(await isAuthentic(evidence))) return false;

  return (
    replay === undefined ||
    guard.record(replay, nowMs + (options?.maxAgeMs ?? DEFAULT_REPLAY_WINDOW_MS))
  );
}

/**
 * Signs a self-report about the local runtime with the node's own Ed25519 key
 * (same JCS canonicalization as checkpoints and release manifests).
 *
 * A verified signature proves the evidence came from that node id and was not
 * altered. It does **not** prove the node runs the software it claims to —
 * only a hardware root of trust can do that, and none is wired up yet
 * (ADR 0004). Treat these claims as claims.
 */
export function createSoftwareAttestationProvider(
  options: SoftwareAttestationOptions,
): AttestationProvider {
  const { identity, claims, maxReplayEntries } = SoftwareAttestationOptionsSchema.parse(options);
  const guard = createReplayGuard(maxReplayEntries);

  return {
    async issue(issueOptions) {
      if (identity === undefined) {
        throw new Error("software attestation: an identity is required to issue evidence");
      }
      return signSelfReport(identity, claims, issueOptions?.challenge);
    },

    verify: (evidence, verifyOptions) => verifyEvidence(evidence, verifyOptions, guard),
  };
}
