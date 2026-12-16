import { readFile } from "node:fs/promises";
import { MS_PER_DAY } from "@mesh/domain";
import { verifyEd25519 } from "@mesh/identity";
import {
  buildSignableGrant,
  canonicalGrantBytes,
  grantIsExpiring,
  type SignedGrant,
  SignedGrantSchema,
} from "@mesh/protocol";
import type { ParsedDoctorOptions } from "./doctor-options.js";
import type { AddCheck } from "./doctor-report.js";

export function checkTrustSettings(add: AddCheck, options: ParsedDoctorOptions): void {
  const { allowedIssuers, trustedGrantRoots, requireCheckpointProof } = options;
  if (allowedIssuers.length === 0) {
    add(
      "warn",
      "issuers",
      "rehydrate accepts any signed checkpoint; set --allowed-issuer or MESH_ALLOWED_ISSUERS",
    );
  } else {
    add("ok", "issuers", `${allowedIssuers.length} allowlisted`);
  }

  if (trustedGrantRoots.length === 0) {
    add(
      "warn",
      "grants",
      "no --grant-root: any signed sender may execute here; grants are not enforced",
    );
  } else {
    const malformed = trustedGrantRoots.filter((root) => !/^[0-9a-f]{64}$/.test(root));
    if (malformed.length > 0) {
      add("fail", "grants", `${malformed.length} root(s) are not Ed25519 public keys`);
    } else {
      add("ok", "grants", `${trustedGrantRoots.length} fleet root(s) trusted`);
    }
  }

  if (requireCheckpointProof) {
    add("ok", "push", "checkpoint pushes must prove who delivered them");
  } else {
    add("warn", "push", "rehydrate accepts an unproven push; set --require-checkpoint-proof");
  }
}

async function judgeGrant(
  add: AddCheck,
  grant: SignedGrant,
  trustedRoots: readonly string[],
): Promise<void> {
  const now = Date.now();
  const verified = await verifyEd25519(
    Buffer.from(grant.issuerPublicKey, "hex"),
    canonicalGrantBytes(buildSignableGrant(grant)),
    Buffer.from(grant.signature, "hex"),
  );
  if (!verified) {
    add("fail", "grant", "signature does not verify");
  } else if (now >= grant.expiresAtMs) {
    add("fail", "grant", "expired; reissue with `mesh-node grant issue`");
  } else if (trustedRoots.length > 0 && !trustedRoots.includes(grant.issuerPublicKey)) {
    add("fail", "grant", "signed by a root this node does not trust");
  } else if (grantIsExpiring(grant, now)) {
    const days = Math.max(0, Math.round((grant.expiresAtMs - now) / MS_PER_DAY));
    add("warn", "grant", `valid, but expires in ~${days}d; reissue soon`);
  } else {
    add("ok", "grant", `valid for ${grant.scopes.executors.join(", ")}`);
  }
}

export async function checkGrantFile(
  add: AddCheck,
  grantFile: string,
  trustedRoots: readonly string[],
): Promise<void> {
  try {
    const parsed = SignedGrantSchema.safeParse(JSON.parse(await readFile(grantFile, "utf8")));
    if (!parsed.success) {
      add("fail", "grant", `${grantFile} is not a valid grant`);
      return;
    }
    await judgeGrant(add, parsed.data, trustedRoots);
  } catch {
    add("fail", "grant", `cannot read ${grantFile}`);
  }
}
