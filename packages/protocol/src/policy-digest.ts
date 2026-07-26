import { canonicalJson } from "./canonical.js";

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function computePolicyDigest(policy: unknown): Promise<string> {
  const canonicalPolicy = canonicalJson(policy);
  const digestBuffer = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalPolicy),
  );

  return toHex(new Uint8Array(digestBuffer));
}
