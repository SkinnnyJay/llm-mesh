import { canonicalJson } from "./canonical.js";
import { DIGEST_ALGORITHM } from "./limits.js";

const HEX_RADIX = 16;
const HEX_CHARS_PER_BYTE = 2;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) =>
    byte.toString(HEX_RADIX).padStart(HEX_CHARS_PER_BYTE, "0"),
  ).join("");
}

export async function computePolicyDigest(policy: unknown): Promise<string> {
  const canonicalPolicy = canonicalJson(policy);
  const digestBuffer = await crypto.subtle.digest(
    DIGEST_ALGORITHM,
    new TextEncoder().encode(canonicalPolicy),
  );

  return toHex(new Uint8Array(digestBuffer));
}
