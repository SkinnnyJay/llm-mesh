import { verifyNodeProfile } from "@mesh/attest";
import type { SignedNodeProfile } from "@mesh/protocol";
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";

/**
 * Reads a node's signed public profile and verifies it before returning.
 * A bad signature, a relabelled nodeId, or an expired profile throws — an
 * unverified profile is never handed back to a caller.
 */
export async function fetchNodeProfile(url: string): Promise<SignedNodeProfile> {
  const base = url.replace(/\/+$/, "");
  const response = await fetchWithTimeout(`${base}/v1/profile`);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `profile fetch failed with status ${response.status} from ${base}`,
    );
  }

  const result = await verifyNodeProfile(await readJsonWithLimit(response));
  if (!result.ok) {
    throw new Error(
      `profile from ${base} rejected: ${result.error.code} ${result.error.message}`,
    );
  }
  return result.value;
}

export function formatNodeProfile(profile: SignedNodeProfile): string {
  const lines = [
    `nodeId:      ${profile.nodeId}`,
    `publicKey:   ${profile.publicKey}`,
    `trust:       ${profile.trustProfile} (self-declared)`,
    `executors:   ${profile.executors.join(", ")}`,
  ];
  if (profile.models !== undefined) {
    lines.push(`models:      ${profile.models.join(", ")}`);
  }
  lines.push(
    `issuedAt:    ${new Date(profile.issuedAtMs).toISOString()}`,
    `expiresAt:   ${new Date(profile.expiresAtMs).toISOString()}`,
    "signature:   verified",
  );
  return lines.join("\n");
}
