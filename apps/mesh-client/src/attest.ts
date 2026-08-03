import { randomBytes } from "node:crypto";
import { createSoftwareAttestationProvider } from "@mesh/attest";
import { createWebCryptoIdentity } from "@mesh/identity";
import {
  AttestationEvidenceSchema,
  type AttestationEvidence,
} from "@mesh/protocol";
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";

const DEFAULT_MAX_AGE_MS = 60_000;

export type FetchAndVerifyAttestationOptions = {
  /** Bound into POST /v1/attestation. Defaults to 32 random hex bytes. */
  challenge?: string;
  /** Reject evidence older than this. Default 60s. */
  maxAgeMs?: number;
  /** After crypto verify, require evidence.nodeId to equal this pin. */
  expectedNodeId?: string;
  /**
   * Use GET /v1/attestation (no challenge). Still verifies signature and
   * optional maxAge / nodeId pin — freshness is clock-based only.
   */
  advisory?: boolean;
};

/**
 * Challenge–response (or advisory GET) against a remote node's attestation
 * endpoint, then verify with a local software provider.
 *
 * A true verify proves the evidence was signed by the key that owns
 * `evidence.nodeId` and (when not advisory) binds our nonce. It does **not**
 * prove the claims inside are true — treat them as self-declared.
 */
export async function fetchAndVerifyAttestation(
  url: string,
  options: FetchAndVerifyAttestationOptions = {},
): Promise<AttestationEvidence> {
  const base = url.replace(/\/+$/, "");
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const advisory = options.advisory === true;
  const challenge =
    options.challenge ?? randomBytes(16).toString("hex");

  let response: Response;
  if (advisory) {
    response = await fetchWithTimeout(`${base}/v1/attestation`);
  } else {
    response = await fetchWithTimeout(`${base}/v1/attestation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge }),
    });
  }

  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `attestation fetch failed with status ${response.status} from ${base}`,
    );
  }

  const body = await readJsonWithLimit(response);
  // Local identity is only a crypto vehicle; verify uses the evidence public key.
  const provider = createSoftwareAttestationProvider({
    identity: await createWebCryptoIdentity(),
  });
  const ok = await provider.verify(
    body,
    advisory
      ? { maxAgeMs }
      : { expectedChallenge: challenge, maxAgeMs },
  );
  if (!ok) {
    throw new Error(
      advisory
        ? `attestation from ${base} rejected: signature, freshness, or kind check failed`
        : `attestation from ${base} rejected: challenge binding, signature, freshness, or replay check failed`,
    );
  }

  const evidence = AttestationEvidenceSchema.parse(body);
  if (
    options.expectedNodeId !== undefined &&
    evidence.nodeId !== options.expectedNodeId
  ) {
    throw new Error(
      `attestation from ${base} rejected: nodeId ${evidence.nodeId} !== expected ${options.expectedNodeId}`,
    );
  }
  return evidence;
}

export function formatAttestation(evidence: AttestationEvidence): string {
  const claimLines = Object.entries(evidence.claims)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `  ${key}: ${value}`);
  const lines = [
    `nodeId:      ${evidence.nodeId}`,
    `publicKey:   ${evidence.publicKey}`,
    `kind:        ${evidence.kind} (self-declared claims)`,
    `issuedAt:    ${new Date(evidence.issuedAtMs).toISOString()}`,
  ];
  if (evidence.challenge !== undefined) {
    lines.push(`challenge:   bound`);
  } else {
    lines.push(`challenge:   none (advisory)`);
  }
  lines.push("claims:");
  lines.push(...(claimLines.length > 0 ? claimLines : ["  (none)"]));
  lines.push("signature:   verified");
  return lines.join("\n");
}
