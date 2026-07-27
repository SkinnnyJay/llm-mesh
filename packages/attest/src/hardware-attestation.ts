import type { AttestationProvider } from "@mesh/protocol";

/**
 * Reserved hardware-rooted backends.
 *
 * They exist as named factories so the seam is visible: a TPM quote or an SGX
 * report would produce the same `AttestationEvidence` shape with `kind` set to
 * `"tpm"` / `"sgx"`, and callers (doctor, `GET /v1/attestation`, future policy
 * gates) would not change. Implementing either means shipping a platform
 * binding and a verifier for the vendor's certificate chain, which is out of
 * scope for this POC — see ADR 0004.
 */
export function createTpmAttestationProvider(): AttestationProvider {
  throw new Error(
    "tpm attestation is not implemented; use createSoftwareAttestationProvider",
  );
}

export function createSgxAttestationProvider(): AttestationProvider {
  throw new Error(
    "sgx attestation is not implemented; use createSoftwareAttestationProvider",
  );
}
