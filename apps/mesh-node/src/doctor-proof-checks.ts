import {
  createSoftwareAttestationProvider,
  issueNodeProfile,
  verifyNodeProfile,
} from "@mesh/attest";
import type { IdentityProvider } from "@mesh/identity";
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";
import type { AddCheck } from "./doctor-report.js";

function healthDetail(reported: string | undefined, nodeId: string | undefined): string {
  if (reported === undefined) return "ok";
  return nodeId === undefined ? reported : `${reported} matches identity`;
}

export async function checkHealth(
  add: AddCheck,
  url: string,
  nodeId: string | undefined,
): Promise<void> {
  try {
    const response = await fetchWithTimeout(`${url}/health`);
    const body = (await readJsonWithLimit(response)) as { ok?: boolean; nodeId?: string };
    if (!body.ok) {
      add("fail", "health", "response ok=false");
    } else if (nodeId !== undefined && body.nodeId !== nodeId) {
      add("fail", "health", `nodeId ${body.nodeId} does not match identity ${nodeId}`);
    } else {
      add("ok", "health", healthDetail(body.nodeId, nodeId));
    }
  } catch (err) {
    add("fail", "health", (err as Error).message);
  }
}

export async function checkAttestation(
  add: AddCheck,
  identity: IdentityProvider | undefined,
  required: boolean,
): Promise<void> {
  const failure = required ? "fail" : "warn";
  if (identity === undefined) {
    add(failure, "attest", "no identity to sign evidence with");
    return;
  }
  try {
    const attestation = createSoftwareAttestationProvider({ identity });
    const evidence = await attestation.issue();
    if (!(await attestation.verify(evidence))) {
      throw new Error("evidence failed its own signature check");
    }
    const claims = Object.entries(evidence.claims)
      .map(([name, value]) => `${name}=${value}`)
      .join(" ");
    add("ok", "attest", `${evidence.kind} ${claims}`);
  } catch (e) {
    add(failure, "attest", (e as Error).message);
  }
}

export async function checkProfile(
  add: AddCheck,
  identity: IdentityProvider | undefined,
): Promise<void> {
  if (identity === undefined) {
    add("warn", "profile", "no identity to sign a profile with");
    return;
  }
  const probe = await issueNodeProfile({
    identity,
    trustProfile: "owned",
    executors: ["probe"],
  });
  const verified = await verifyNodeProfile(probe);
  if (verified.ok) {
    add("ok", "profile", `${probe.nodeId} self-signed and verified`);
  } else {
    add("fail", "profile", verified.error.message);
  }
}
